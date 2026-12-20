import { useSyncExternalStore } from 'react';
import {
  api,
  ApiError,
  type Action,
  type AgentStep,
  type Entry,
  type IndexStatus,
  type Listing,
  type Message,
  type PendingPath,
  type Root,
  type SpendV1,
  type TrashPlace,
  type ThreadSummary,
} from './api';
import { baseName, lsGet, lsSet, parentOf, rootPaths, setPlaces, setRoots, shareOf, type SortKey } from './util';
import { signalSignedOut } from './auth';
import type { CtxMenu } from './menu';

export type ViewMode = 'list' | 'columns' | 'icons' | 'photos';
export type Feature = 'files' | 'photos' | 'organize';
export type Theme = 'system' | 'light' | 'dark';

export interface ListingState {
  data?: Listing;
  loading: boolean;
  error?: string;
  status?: number;
  at: number;
}
export interface ToastAction {
  label: string;
  run: () => void;
  /** Keep the toast open after the click (Undo turns it into "Undoing…"). */
  keep?: boolean;
}
export interface Toast {
  id: number;
  text: string;
  detail?: string;
  tone?: 'info' | 'ok' | 'warn' | 'claude';
  action?: ToastAction;
  actions?: ToastAction[];
  busy?: boolean;
  /** How long it stays (ms), for the v2 Undo countdown ring; absent while it waits for a result. */
  total?: number;
  /** Bumped when the timer restarts, so the ring starts over. */
  timerKey?: number;
}
export interface MenuState {
  x: number;
  y: number;
  paths: string[];
  /** folder the menu was opened in (background menus act on it) */
  folder: string;
  background: boolean;
}
export interface SheetState {
  action: Exclude<Action, { type: 'chat' } | { type: 'rename' } | { type: 'apply_plan' } | { type: 'summarize' } | { type: 'answer' } | { type: 'proposal' } | { type: 'consent_request' } | { type: 'integration_key' } | { type: 'action_proposal' } | { type: 'plan_status' } | { type: 'agent_task' } | { type: 'content_consent' } | { type: 'consent' }>;
  x?: number;
  y?: number;
}
export type DialogState = { kind: 'picker'; sources: string[] } | { kind: 'info'; path: string };

export interface State {
  feature: Feature;
  roots: Root[];
  trash: TrashPlace[];
  warnPrefixes: string[];
  listings: Record<string, ListingState>;
  cwd: string;
  history: string[];
  hIndex: number;
  view: ViewMode;
  expanded: ReadonlySet<string>;
  selection: ReadonlySet<string>;
  anchor: string | null;
  focus: string | null;
  sort: { key: SortKey; dir: 1 | -1 };
  searchQ: string;
  searchScope: 'all' | 'here';
  searchKind: string;
  searchResults: Entry[] | null;
  searchLoading: boolean;
  searchMs: number;
  threads: ThreadSummary[];
  threadsLoaded: boolean;
  openThread: number | null;
  threadData: Record<number, Message[]>;
  /** Per-step events of agents' work in each conversation (agent.step), the last 50. */
  threadSteps: Record<number, AgentStep[]>;
  /** A conversation's spend (spend.v1), when a background run reported some. */
  threadSpend: Record<number, SpendV1>;
  pending: Record<string, PendingPath>;
  agentOnline: boolean;
  /** Connected agents by mode (interactive sessions, the background runner). */
  agentModes: { interactive: number; runner: number } | null;
  applierOnline: boolean;
  applierMode: 'auto' | 'agent';
  /** The host applier service runs approved downloads itself (Settings -> Tools). */
  installRunner: boolean;
  connected: boolean;
  index: IndexStatus | null;
  favorites: string[];
  theme: Theme;
  claudeOpen: boolean;
  sidebarOpen: boolean;
  quickLook: string | null;
  menu: MenuState | null;
  sheet: SheetState | null;
  dialog: DialogState | null;
  renaming: string | null;
  showHidden: boolean;
  dropTarget: string | null;
  externalDrag: boolean;
  toasts: Toast[];
  composerMode: 'new' | 'continue';
  composerFocus: number;
  /** Text to put in the composer (the palette's "Ask Claude about …"); the composer takes it and clears it. */
  composerDraft: string | null;
  isMobile: boolean;
  settingsOpen: boolean;
  ctx: CtxMenu | null;
  /** Paths copied with "Copy path", pasted as a reference into the composer. */
  copiedPaths: string[];
  annShow: boolean;
  annLine: boolean;
  annOnly: boolean;
  annCard: { id: number; x: number; y: number } | null;
}

const mq = typeof window !== 'undefined' ? window.matchMedia('(max-width: 760px)') : null;

function initialCwd(): string {
  const h = decodeURIComponent(location.hash.slice(1));
  if (h.startsWith('/') && h.length > 1) return h.replace(/\/+$/, '');
  // Empty until /api/roots answers; loadRoots() then opens the first root.
  return lsGet('nasb.cwd', '');
}

const startCwd = initialCwd();

const startFeature: Feature = location.hash.startsWith('#photos') ? 'photos' : location.hash.startsWith('#organize') ? 'organize' : location.hash.startsWith('#/') ? 'files' : lsGet<Feature>('afs.feature', 'files') === 'photos' ? 'photos' : 'files';

let state: State = {
  feature: startFeature,
  roots: [],
  trash: [],
  warnPrefixes: [],
  listings: {},
  cwd: startCwd,
  history: [startCwd],
  hIndex: 0,
  view: lsGet<ViewMode>('nasb.view', 'list'),
  expanded: new Set(),
  selection: new Set(),
  anchor: null,
  focus: null,
  sort: lsGet('nasb.sort', { key: 'name' as SortKey, dir: 1 as 1 | -1 }),
  searchQ: '',
  searchScope: 'all',
  searchKind: '',
  searchResults: null,
  searchLoading: false,
  searchMs: 0,
  threads: [],
  threadsLoaded: false,
  openThread: null,
  threadData: {},
  threadSteps: {},
  threadSpend: {},
  pending: {},
  agentOnline: false,
  agentModes: null,
  applierOnline: false,
  applierMode: 'auto',
  installRunner: false,
  connected: false,
  index: null,
  favorites: lsGet<string[]>('nasb.favorites', []),
  theme: ((): Theme => {
    try {
      const t = localStorage.getItem('nasb.theme');
      return t === 'light' || t === 'dark' ? t : 'system';
    } catch {
      return 'system';
    }
  })(),
  claudeOpen: mq?.matches ? false : lsGet('nasb.claudeOpen', false),
  sidebarOpen: false,
  quickLook: null,
  menu: null,
  sheet: null,
  dialog: null,
  renaming: null,
  showHidden: false,
  dropTarget: null,
  externalDrag: false,
  toasts: [],
  composerMode: 'new',
  composerFocus: 0,
  composerDraft: null,
  isMobile: !!mq?.matches,
  settingsOpen: false,
  ctx: null,
  copiedPaths: [],
  annShow: lsGet('afs.ann.show', true),
  annLine: lsGet('afs.ann.line', typeof window !== 'undefined' && window.matchMedia('(max-width: 760px)').matches), // phones show notes as a second line
  annOnly: false,
  annCard: null,
};

const listeners = new Set<() => void>();
export const getState = () => state;
export function set(patch: Partial<State> | ((s: State) => Partial<State>)) {
  const p = typeof patch === 'function' ? patch(state) : patch;
  state = { ...state, ...p };
  listeners.forEach((l) => l());
}
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
export const subscribeMain = subscribe;
/** Listeners for the server's "photos" events (folder edits, retraining, labels). */
export const photoEvents = new Set<(d: { kind: string; path?: string }) => void>();
/** Questions were asked, answered or forgotten somewhere (badge counts refresh). */
export const questionEvents = new Set<() => void>();
/** A plan changed state (applying, applied, refused, undone): conversation status lines and the sidebar follow. */
export interface PlanEvent {
  id: string;
  state: string;
  counts?: Record<string, number>;
  thread_id?: number | null;
  organizer?: string;
  origin?: string | null;
  problems?: string[];
  undo?: string;
  undo_failed?: string;
}
export const planEvents = new Set<(d: PlanEvent) => void>();
/**
 * Hooks the new shell installs (v1 leaves them empty): "Organize…" from a menu starts or resumes an organization
 * instead of opening the old organizer screens.
 */
export const shellHooks: {
  organize?: (folders: string[], lens: 'auto' | 'files' | 'photos' | 'both') => void;
  /** The new shell's inspector for these items (a bottom sheet on a phone). */
  info?: (paths: string[]) => void;
} = {};
/** A setting changed in the app (its key): the shell switch, the applier mode. */
export const settingsEvents = new Set<(d: { key: string }) => void>();
/** Any server event by name (the v2 shell's Activity, organizations and home follow these). */
export const anyEvents = new Set<(name: string, d: unknown) => void>();
/** Download requests changed (asked, approved, installing, done, failed). */
export const toolEvents = new Set<(d: { kind: string; id?: number; progress?: number | null }) => void>();
export function useStore<T>(sel: (s: State) => T): T {
  return useSyncExternalStore(subscribe, () => sel(state));
}

mq?.addEventListener('change', (e) => set({ isMobile: e.matches, claudeOpen: e.matches ? false : lsGet('nasb.claudeOpen', false), sidebarOpen: false }));

// ------------------------------------------------------------------ entries

/** Every entry seen in a listing or search result, by path. */
export const entryMap = new Map<string, Entry>();
function registerEntries(list: Entry[]) {
  for (const e of list) entryMap.set(e.path, e);
}

/** The order the current view shows items in (for shift-click and arrows). */
export const nav: { order: string[]; cols: number; vstep?: (focus: string | null, dir: 1 | -1) => number } = { order: [], cols: 1 };

// ------------------------------------------------------------------ toasts

let toastId = 1;
let timerSeq = 1;
/** Each toast's timer: when it ends, and what is left while the toasts are paused (hover or focus). */
const toastTimers = new Map<number, { timer?: ReturnType<typeof setTimeout>; until: number; left: number }>();
let toastsPaused = false;
function armToast(id: number, ms: number) {
  const cur = toastTimers.get(id);
  clearTimeout(cur?.timer);
  if (ms <= 0) {
    toastTimers.delete(id);
    return;
  }
  const entry = { until: Date.now() + ms, left: ms, timer: undefined as ReturnType<typeof setTimeout> | undefined };
  if (!toastsPaused) entry.timer = setTimeout(() => dismissToast(id), ms);
  toastTimers.set(id, entry);
}
/** Show a toast; returns its id. ms 0 keeps it until updateToast gives it a time (a plan still applying). */
export function toast(text: string, opts: Omit<Toast, 'id' | 'text'> & { ms?: number } = {}): number {
  const id = toastId++;
  const { ms, ...rest } = opts;
  const t = ms ?? (opts.action || opts.actions?.length ? 7000 : 4200);
  set((s) => ({ toasts: [...s.toasts.slice(-3), { id, text, ...rest, total: t > 0 ? t : undefined, timerKey: timerSeq++ }] }));
  armToast(id, t);
  return id;
}
/** Change a toast in place (its text, actions, tone) and restart its timer. */
export function updateToast(id: number, patch: Partial<Omit<Toast, 'id'>>, ms = 8000) {
  if (!state.toasts.some((t) => t.id === id)) return false;
  set((s) => ({ toasts: s.toasts.map((t) => (t.id === id ? { ...t, ...patch, total: ms > 0 ? ms : undefined, timerKey: timerSeq++ } : t)) }));
  armToast(id, ms);
  return true;
}
export const dismissToast = (id: number) => {
  clearTimeout(toastTimers.get(id)?.timer);
  toastTimers.delete(id);
  set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
};
/** Hover or focus on the toasts: every timer stops (nothing important expires while you read it). */
export function pauseToasts() {
  if (toastsPaused) return;
  toastsPaused = true;
  const now = Date.now();
  for (const e of toastTimers.values()) {
    clearTimeout(e.timer);
    e.timer = undefined;
    e.left = Math.max(800, e.until - now);
  }
}
export function resumeToasts() {
  if (!toastsPaused) return;
  toastsPaused = false;
  const now = Date.now();
  for (const [id, e] of toastTimers) {
    e.until = now + e.left;
    e.timer = setTimeout(() => dismissToast(id), e.left);
  }
}
/** ⌘Z: run the Undo of the newest toast that offers one. Returns false when none does. */
export function undoFromToast(): boolean {
  for (let i = state.toasts.length - 1; i >= 0; i--) {
    const t = state.toasts[i];
    const a = [...(t.action ? [t.action] : []), ...(t.actions ?? [])].find((x) => /^undo$/i.test(x.label));
    if (a) {
      a.run();
      return true;
    }
  }
  return false;
}

// ------------------------------------------------------------------ plan toasts ("Moved 3 items · Undo · Details")

const nItems = (k: number, one: string, many = one + 's') => `${k.toLocaleString()} ${k === 1 ? one : many}`;
/** What an action does, before ("Moving 3 items…") and after ("Moved 3 items"). */
export function actionWords(a: Action): { doing: string; done: string } {
  switch (a.type) {
    case 'move':
      return { doing: `Moving ${nItems(a.sources.length, 'item')}…`, done: `Moved ${nItems(a.sources.length, 'item')}` };
    case 'rename':
      return { doing: `Renaming “${baseName(a.source)}”…`, done: `Renamed to “${a.newName}”` };
    case 'mkdir':
      return { doing: `Creating “${a.name}”…`, done: `Created folder “${a.name}”` };
    case 'trash':
      return { doing: `Moving ${nItems(a.sources.length, 'item')} to the Recycle Bin…`, done: `Moved ${nItems(a.sources.length, 'item')} to the Recycle Bin` };
    default:
      return { doing: 'Applying the plan…', done: 'Applied the plan' };
  }
}
/** "Moved 722 items, recycled 28" from the applier's counts (an organizer's plan). */
export function countsWords(c: Record<string, number> = {}): string {
  const parts: string[] = [];
  if (c.moved) parts.push(`moved ${nItems(c.moved, 'item')}`);
  if (c.renamed) parts.push(`renamed ${nItems(c.renamed, 'item')}`);
  if (c.recycled) parts.push(`recycled ${nItems(c.recycled, 'item')}`);
  if (c.created) parts.push(`created ${nItems(c.created, 'folder')}`);
  const s = parts.join(', ') || `${nItems(c.done ?? 0, 'change')} done`;
  return s[0].toUpperCase() + s.slice(1);
}

interface PlanToast {
  toast: number;
  threadId: number | null;
  done: string | null;
  prefix?: string;
}
const planToasts = new Map<string, PlanToast>();
/** The latest event per plan for a minute: a small plan can finish before its POST's answer arrives here. */
const recentPlanEvents = new Map<string, { at: number; ev: PlanEvent }>();
const details = (threadId: number | null): ToastAction[] => (threadId ? [{ label: 'Details', run: () => openThread(threadId) }] : []);

/**
 * The toast for a change the applier makes (a drop, a rename, an organizer's plan): "Moving…", then
 * "Moved 3 items · Undo · Details" when the result arrives. Details opens the conversation; the chat never
 * opens by itself.
 */
export function planToast(planId: string, threadId: number | null, doing: string, done: string | null = null, detail?: string, prefix?: string) {
  const waiting = !state.applierOnline;
  const id = toast(waiting ? 'Approved: waiting for the applier' : doing, {
    tone: 'ok',
    busy: !waiting,
    detail: waiting ? 'The applier service is not running. The change waits until it starts.' : detail,
    actions: details(threadId),
    ms: 0,
  });
  planToasts.set(planId, { toast: id, threadId, done, prefix });
  const early = recentPlanEvents.get(planId);
  if (early && Date.now() - early.at < 60_000) onPlanEvent(early.ev);
  // A result that never comes (the applier stopped): stop showing "…" after a while; Details still tells.
  setTimeout(() => {
    const p = planToasts.get(planId);
    if (p?.toast === id && state.toasts.find((t) => t.id === id)?.busy) updateToast(id, { busy: false, detail: 'Still working on it: Details shows the progress.' }, 6000);
  }, 45_000);
}

/** Undo an applied plan from the app (the applier service puts everything back from its journal). */
export async function undoPlan(planId: string, threadId: number | null = null) {
  const existing = planToasts.get(planId);
  const tid = existing && state.toasts.some((t) => t.id === existing.toast) ? existing.toast : toast('Undoing…', { tone: 'ok', busy: true, ms: 0, actions: details(threadId) });
  updateToast(tid, { text: 'Undoing…', busy: true, tone: 'ok', detail: undefined, actions: details(threadId ?? existing?.threadId ?? null) }, 0);
  planToasts.set(planId, { toast: tid, threadId: threadId ?? existing?.threadId ?? null, done: existing?.done ?? null });
  try {
    const r = await fetch(`/api/v1/plans/${planId}/undo`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      planToasts.delete(planId);
      updateToast(tid, { text: 'Could not undo', busy: false, tone: 'warn', detail: d.error || `HTTP ${r.status}` }, 12000);
      return false;
    }
    return true;
  } catch {
    planToasts.delete(planId);
    updateToast(tid, { text: 'Could not undo', busy: false, tone: 'warn', detail: 'Could not reach the server' }, 8000);
    return false;
  }
}

function onPlanEvent(d: PlanEvent) {
  const p = planToasts.get(d.id);
  if (!p || d.undo === 'requested') return;
  const threadId = p.threadId ?? d.thread_id ?? null;
  if (d.undo_failed) {
    planToasts.delete(d.id);
    updateToast(p.toast, { text: 'Could not undo', busy: false, tone: 'warn', detail: d.undo_failed, actions: details(threadId) }, 12000);
  } else if (d.state === 'applying') {
    updateToast(p.toast, { busy: true, text: state.toasts.find((t) => t.id === p.toast)?.text.replace('Approved: waiting for the applier', 'Applying…') ?? 'Applying…', detail: undefined }, 0);
  } else if (d.state === 'applied' || d.state === 'partial') {
    const skipped = (d.counts?.skipped ?? 0) + (d.counts?.errors ?? 0);
    updateToast(p.toast, {
      text: p.done ?? (p.prefix ? `${p.prefix}: ${countsWords(d.counts).replace(/^./, (c) => c.toLowerCase())}` : countsWords(d.counts)),
      busy: false,
      tone: d.state === 'partial' ? 'warn' : 'ok',
      detail: d.state === 'partial' ? `${nItems(skipped, 'item')} skipped${d.problems?.[0] ? `: ${d.problems[0]}` : ''}` : undefined,
      actions: [{ label: 'Undo', keep: true, run: () => void undoPlan(d.id, threadId) }, ...details(threadId)],
    }, 10000);
  } else if (d.state === 'undone') {
    planToasts.delete(d.id);
    updateToast(p.toast, { text: `Undone: moved back ${nItems(d.counts?.moved_back ?? 0, 'item')}`, busy: false, tone: 'ok', detail: undefined, actions: details(threadId) }, 7000);
  } else if (d.state === 'refused') {
    planToasts.delete(d.id);
    updateToast(p.toast, { text: 'Not applied', busy: false, tone: 'warn', detail: d.problems?.[0] ?? 'The applier refused the plan.', actions: details(threadId) }, 12000);
  }
}

// ------------------------------------------------------------------ listings and navigation

export async function loadRoots() {
  try {
    const r = await api.roots();
    const first = rootPaths().length === 0;
    setRoots(r.roots.map((x) => x.path));
    setPlaces(r.roots);
    set({ roots: r.roots, trash: r.trash ?? [], warnPrefixes: r.warnPrefixes ?? [] });
    // A remembered folder outside this server's roots (another instance) falls back to the first root. A deep
    // link into the root filesystem's place ("/", shown as Home) is inside it: "/" + "/" is not a prefix of "/home/…".
    const cwd = state.cwd;
    const inside = (p: string, root: string) => root === '/' ? p.startsWith('/') : p === root || p.startsWith(root + '/');
    if (first && r.roots.length && !r.roots.some((x) => inside(cwd, x.path))) {
      // The new shell opens on Home: it only needs a folder to start from, not a navigation.
      if (state.feature === 'files' && !shellHooks.organize) navigate(r.roots[0].path, { push: false });
      else set({ cwd: r.roots[0].path, history: [r.roots[0].path], hIndex: 0 });
    }
  } catch {
    /* retried on refresh */
  }
}

/** Where a recycled path goes, as the server reported it: the volume's recycle bin. */
export function recycleBinOf(p: string): string {
  const t = state.trash.filter((x) => p === x.for || p.startsWith(x.for + '/')).sort((a, b) => b.for.length - a.for.length)[0];
  return t ? t.path : 'the Recycle Bin';
}

/** Switch between the Files and Photos organizers. */
export function setFeature(feature: Feature) {
  if (state.feature === feature) return;
  lsSet('afs.feature', feature);
  set({ feature, sidebarOpen: false, menu: null, sheet: null, dialog: null, quickLook: null });
  if (feature === 'files') {
    history.replaceState(null, '', '#' + encodeURI(state.cwd));
    void loadListing(state.cwd);
  }
}

const inflight = new Map<string, Promise<void>>();
export function loadListing(path: string, opts: { force?: boolean } = {}): Promise<void> {
  if (!path) return Promise.resolve();
  const cur = state.listings[path];
  if (cur?.data && !opts.force && !cur.error) return Promise.resolve();
  const running = inflight.get(path);
  if (running) return running;
  set((s) => ({ listings: { ...s.listings, [path]: { ...(s.listings[path] ?? { at: 0 }), loading: true } } }));
  const p = api
    .list(path, state.showHidden)
    .then((data) => {
      registerEntries(data.entries);
      const names = new Set(data.entries.map((e) => e.path));
      set((s) => {
        // Drop selected items that vanished from this folder.
        let selection = s.selection;
        if ([...selection].some((sp) => parentOf(sp) === path && !names.has(sp)))
          selection = new Set([...selection].filter((sp) => parentOf(sp) !== path || names.has(sp)));
        return { listings: { ...s.listings, [path]: { data, loading: false, at: Date.now() } }, selection };
      });
      applyFolderView(path);
    })
    .catch((e: unknown) => {
      const err = e instanceof ApiError ? e : null;
      set((s) => ({
        listings: {
          ...s.listings,
          [path]: { data: s.listings[path]?.data, loading: false, at: Date.now(), error: err?.message ?? 'Network error', status: err?.status },
        },
      }));
    })
    .finally(() => inflight.delete(path));
  inflight.set(path, p);
  return p;
}

function syncHash(path: string) {
  lsSet('nasb.cwd', path);
  if (state.feature !== 'files') return;
  const h = '#' + encodeURI(path);
  if (location.hash !== h) history.replaceState(null, '', h);
}

export function ancestors(path: string): string[] {
  const share = shareOf(path);
  const out = [share];
  let cur = share;
  for (const seg of path.slice(share.length).split('/').filter(Boolean)) {
    cur += '/' + seg;
    out.push(cur);
  }
  return out;
}

export function navigate(path: string, opts: { push?: boolean; select?: string[] } = {}) {
  const push = opts.push ?? true;
  set((s) => {
    let history = s.history;
    let hIndex = s.hIndex;
    if (push && s.history[s.hIndex] !== path) {
      history = [...s.history.slice(0, s.hIndex + 1), path].slice(-100);
      hIndex = history.length - 1;
    }
    const sel = opts.select ?? [];
    return {
      cwd: path,
      history,
      hIndex,
      selection: new Set(sel),
      anchor: sel[0] ?? null,
      focus: sel[0] ?? null,
      searchQ: '',
      searchResults: null,
      renaming: null,
      sidebarOpen: false,
    };
  });
  const cur = state.listings[path];
  if (cur?.data) applyFolderView(path);
  void loadListing(path, { force: !cur || Date.now() - cur.at > 5000 });
  if (state.view === 'columns') ancestors(path).forEach((a) => void loadListing(a));
  syncHash(path);
}

/** Change the open folder without touching the selection or history (columns view). */
export function setCwdQuiet(path: string) {
  set((s) => {
    const history = s.history.slice();
    history[s.hIndex] = path;
    return { cwd: path, history };
  });
  void loadListing(path);
  syncHash(path);
}

export function back() {
  if (state.hIndex <= 0) return;
  const hIndex = state.hIndex - 1;
  set({ hIndex });
  navigate(state.history[hIndex], { push: false });
}
export function forward() {
  if (state.hIndex >= state.history.length - 1) return;
  const hIndex = state.hIndex + 1;
  set({ hIndex });
  navigate(state.history[hIndex], { push: false });
}
export function up() {
  const { cwd } = state;
  if (shareOf(cwd) === cwd) return;
  navigate(parentOf(cwd), { select: [cwd] });
}

/** Reveal an item: open its folder and select it. */
export function reveal(path: string) {
  const e = entryMap.get(path);
  if (e?.type === 'dir' && shareOf(path) === path) return navigate(path);
  navigate(parentOf(path), { select: [path] });
}

export function openEntry(e: Entry) {
  if (e.type === 'dir') navigate(e.path);
  else set({ quickLook: e.path, selection: new Set([e.path]), anchor: e.path, focus: e.path });
}

// ------------------------------------------------------------------ the view per folder (Lagoon 2)
// The new design opens a folder that is mostly photos (60 % or more) in the photo view; the view switch can change it
// for that folder at any time (remembered per folder). Other folders use the view you picked last. v1 is unchanged.
let folderViews: Record<string, ViewMode> = lsGet('afs.folderViews', {});
let photoDefault = false;
/** Turn on the per-folder views (the new shell does at start). */
export const usePhotoDefault = (on: boolean) => {
  photoDefault = on;
};
/** The share of photos and videos in a folder (null before its listing is read). */
export function photoShare(path: string): number | null {
  const l = state.listings[path]?.data?.entries;
  if (!l) return null;
  const files = l.filter((e) => e.type === 'file');
  if (files.length < 6) return 0;
  return files.filter((e) => e.kind === 'image' || e.kind === 'video').length / files.length;
}
function folderView(path: string): ViewMode {
  const own = folderViews[path];
  if (own) return own;
  if ((photoShare(path) ?? 0) >= 0.6) return 'photos';
  const base = lsGet<ViewMode>('nasb.view', 'list');
  return base === 'photos' ? 'icons' : base;
}
function applyFolderView(path: string) {
  if (!photoDefault || path !== state.cwd) return;
  const v = folderView(path);
  if (v !== state.view) set({ view: v });
}

export function setView(view: ViewMode) {
  if (photoDefault) {
    const cwd = state.cwd;
    const photoish = (photoShare(cwd) ?? 0) >= 0.6;
    if (photoish || view === 'photos') folderViews = { ...folderViews, [cwd]: view };
    else {
      lsSet('nasb.view', view);
      if (folderViews[cwd]) {
        const { [cwd]: _drop, ...rest } = folderViews;
        folderViews = rest;
      }
    }
    const keys = Object.keys(folderViews);
    if (keys.length > 300) folderViews = Object.fromEntries(keys.slice(-300).map((k) => [k, folderViews[k]]));
    lsSet('afs.folderViews', folderViews);
  } else lsSet('nasb.view', view);
  set({ view });
  if (view === 'columns') ancestors(state.cwd).forEach((a) => void loadListing(a));
}

export function setSort(key: SortKey) {
  set((s) => {
    const sort = { key, dir: (s.sort.key === key ? -s.sort.dir : key === 'name' || key === 'kind' ? 1 : -1) as 1 | -1 };
    lsSet('nasb.sort', sort);
    return { sort };
  });
}

export function toggleExpand(path: string, force?: boolean) {
  set((s) => {
    const ex = new Set(s.expanded);
    const open = force ?? !ex.has(path);
    if (open) ex.add(path);
    else ex.delete(path);
    return { expanded: ex };
  });
  if (state.expanded.has(path)) void loadListing(path);
}

export function setShowHidden(on: boolean) {
  set({ showHidden: on });
  Object.keys(state.listings).forEach((p) => void loadListing(p, { force: true }));
}

export function refreshDirs(dirs: string[]) {
  const loaded = Object.keys(state.listings);
  const targets = new Set<string>();
  for (const d of dirs) for (const p of loaded) if (p === d || p.startsWith(d + '/')) targets.add(p);
  targets.forEach((p) => void loadListing(p, { force: true }));
  void loadRoots();
  if (state.searchQ) runSearch();
}

// ------------------------------------------------------------------ selection

type Mods = { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean };

export function selectClick(path: string, e: Mods, order: string[] = nav.order) {
  const s = state;
  const toggle = e.metaKey || e.ctrlKey;
  if (e.shiftKey && s.anchor && order.includes(s.anchor) && order.includes(path)) {
    const a = order.indexOf(s.anchor);
    const b = order.indexOf(path);
    const range = order.slice(Math.min(a, b), Math.max(a, b) + 1);
    const selection = toggle ? new Set([...s.selection, ...range]) : new Set(range);
    set({ selection, focus: path, renaming: null });
  } else if (toggle) {
    const selection = new Set(s.selection);
    if (selection.has(path)) selection.delete(path);
    else selection.add(path);
    set({ selection, anchor: path, focus: path, renaming: null });
  } else {
    set({ selection: new Set([path]), anchor: path, focus: path, renaming: s.renaming === path ? path : null });
  }
}

export const selectOnly = (path: string) => set({ selection: new Set([path]), anchor: path, focus: path });
export const selectPaths = (paths: string[]) => set({ selection: new Set(paths), anchor: paths[0] ?? null, focus: paths[paths.length - 1] ?? null });
export const clearSelection = () => set({ selection: new Set(), anchor: null, renaming: null });
export const selectAll = () => set({ selection: new Set(nav.order), anchor: nav.order[0] ?? null });

export function moveFocus(delta: number, extend: boolean) {
  const order = nav.order;
  if (!order.length) return;
  const cur = state.focus ? order.indexOf(state.focus) : -1;
  let next = cur < 0 ? (delta > 0 ? 0 : order.length - 1) : cur + delta;
  next = Math.max(0, Math.min(order.length - 1, next));
  const path = order[next];
  if (extend) {
    const anchor = state.anchor && order.includes(state.anchor) ? state.anchor : order[cur < 0 ? next : cur];
    const a = order.indexOf(anchor);
    set({ selection: new Set(order.slice(Math.min(a, next), Math.max(a, next) + 1)), anchor, focus: path });
  } else {
    set({ selection: new Set([path]), anchor: path, focus: path });
  }
}

// ------------------------------------------------------------------ search

let searchTimer: ReturnType<typeof setTimeout> | undefined;
let searchSeq = 0;
export function setSearch(q: string, opts: Partial<Pick<State, 'searchScope' | 'searchKind'>> = {}) {
  set({ searchQ: q, ...opts, searchLoading: !!q.trim() });
  clearTimeout(searchTimer);
  if (!q.trim()) {
    set({ searchResults: null, searchLoading: false });
    return;
  }
  searchTimer = setTimeout(runSearch, 220);
}

export async function runSearch() {
  const { searchQ, searchScope, searchKind, cwd } = state;
  if (!searchQ.trim()) return;
  const seq = ++searchSeq;
  try {
    const r = await api.search(searchQ, searchScope === 'here' ? cwd : undefined, searchKind || undefined, 300);
    if (seq !== searchSeq) return;
    registerEntries(r.results);
    set({ searchResults: r.results, searchLoading: false, searchMs: r.ms, index: r.index });
  } catch {
    if (seq === searchSeq) set({ searchResults: [], searchLoading: false });
  }
}

// ------------------------------------------------------------------ favorites and theme

export function toggleFavorite(path: string) {
  set((s) => {
    const favorites = s.favorites.includes(path) ? s.favorites.filter((f) => f !== path) : [...s.favorites, path];
    lsSet('nasb.favorites', favorites);
    return { favorites };
  });
}

export function setTheme(theme: Theme) {
  try {
    if (theme === 'system') localStorage.removeItem('nasb.theme');
    else localStorage.setItem('nasb.theme', theme);
  } catch {
    /* ignore */
  }
  if (theme === 'system') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
  set({ theme });
}

export function setClaudeOpen(open: boolean) {
  if (!state.isMobile) lsSet('nasb.claudeOpen', open);
  set({ claudeOpen: open });
}

// ------------------------------------------------------------------ threads

export async function loadThreads() {
  try {
    const r = await api.threads();
    set({
      threads: r.threads, threadsLoaded: true, pending: pendingMap(r.pending), agentOnline: r.agentOnline, applierOnline: !!r.applierOnline,
      applierMode: r.applierMode === 'agent' ? 'agent' : 'auto', installRunner: !!r.installRunner,
    });
  } catch {
    /* retried on reconnect */
  }
}

const pendingMap = (list: PendingPath[]) => Object.fromEntries(list.map((p) => [p.path, p]));

export async function loadThread(id: number) {
  try {
    const r = await api.thread(id);
    set((s) => ({ threadData: { ...s.threadData, [id]: r.messages }, threads: upsertThread(s.threads, r.thread) }));
    markReadIfVisible(id);
    void loadThreadWork(id);
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) set((s) => ({ openThread: s.openThread === id ? null : s.openThread }));
  }
}

/** A conversation's step events and spend (both optional: an old server has neither). */
async function loadThreadWork(id: number) {
  const get = (u: string) => fetch(u).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const [st, sp] = await Promise.all([get(`/api/v1/threads/${id}/steps`), get(`/api/v1/threads/${id}/spend`)]);
  set((s) => ({
    ...(st?.steps ? { threadSteps: { ...s.threadSteps, [id]: st.steps as AgentStep[] } } : {}),
    ...(sp?.spend ? { threadSpend: { ...s.threadSpend, [id]: sp.spend as SpendV1 } } : {}),
  }));
}

/** Insert or replace a thread summary. An older copy never replaces a newer one: a slow GET answered before the
 * applier finished must not turn a done thread back to "working". */
function upsertThread(list: ThreadSummary[], t: ThreadSummary): ThreadSummary[] {
  const cur = list.find((x) => x.id === t.id);
  if (cur && cur.updated_at > t.updated_at) return list;
  const rest = list.filter((x) => x.id !== t.id);
  return [t, ...rest].sort((a, b) => b.updated_at - a.updated_at);
}

export function openThread(id: number | null) {
  set({ openThread: id, composerMode: id ? 'continue' : 'new', claudeOpen: true });
  if (id) {
    markReadIfVisible(id);
    void loadThread(id);
  }
}

export function markReadIfVisible(id: number) {
  const t = state.threads.find((x) => x.id === id);
  if (t?.unread_for_user && state.openThread === id && state.claudeOpen && document.visibilityState === 'visible') {
    set((s) => ({ threads: s.threads.map((x) => (x.id === id ? { ...x, unread_for_user: false } : x)) }));
    void api.markRead(id).catch(() => {});
  }
}
document.addEventListener('visibilitychange', () => state.openThread && markReadIfVisible(state.openThread));

export function focusComposer() {
  set((s) => ({ claudeOpen: true, composerFocus: s.composerFocus + 1 }));
}

/** Open the panel with a request already typed (the palette's "Ask Claude about …"). */
export function askClaudeText(text: string) {
  set((s) => ({ claudeOpen: true, composerDraft: text, composerFocus: s.composerFocus + 1 }));
}

/** Put items in the composer and focus it. */
export function askClaude(paths: string[]) {
  if (paths.length) set({ selection: new Set(paths), anchor: paths[0], focus: paths[paths.length - 1] });
  focusComposer();
}

/**
 * Send a message or an action. The chat panel opens only for a chat message typed in it (`fromChat`): a drop,
 * a rename, a new folder, a recycle, a summary request or an organizer's plan shows a toast instead, whose
 * Details opens the conversation.
 */
export async function sendMessage(text: string, action: Action, opts: { mode?: 'new' | 'continue'; selection?: string[]; fromChat?: boolean } = {}) {
  const mode = opts.mode ?? state.composerMode;
  const selection = opts.selection ?? [...state.selection];
  const target = mode === 'continue' ? state.openThread : null;
  const inChat = !!opts.fromChat;
  try {
    const r = target ? await api.addMessage(target, text, selection, action) : await api.createThread(text, selection, action);
    set((s) => ({
      threads: upsertThread(s.threads, r.thread),
      threadData: { ...s.threadData, [r.thread.id]: [...(s.threadData[r.thread.id] ?? []).filter((m) => m.id !== r.message.id), r.message] },
      ...(inChat ? { openThread: r.thread.id, composerMode: 'continue' as const, claudeOpen: true } : {}),
    }));
    void loadThread(r.thread.id);
    const planId = r.plan ?? (r.message.action && 'plan' in r.message.action ? (r.message.action as { plan?: string }).plan : undefined);
    if (action.type !== 'chat' && planId && state.applierMode === 'auto') {
      const w = actionWords(action);
      planToast(planId, r.thread.id, w.doing, action.type === 'apply_plan' ? null : w.done);
    } else if (!inChat) {
      const what = action.type === 'summarize' ? 'Asked for summaries' : action.type === 'chat' ? 'Asked Claude' : 'Sent to Claude';
      toast(state.agentOnline ? what : 'Queued for Claude', {
        tone: 'ok',
        detail: state.agentOnline ? r.message.text.split('\n')[0] : 'Claude is offline. It will pick this up when it connects.',
        actions: details(r.thread.id),
      });
    }
    return true;
  } catch (e) {
    toast(e instanceof ApiError ? e.message : 'Could not reach the server', { tone: 'warn' });
    return false;
  }
}

export async function deleteThread(id: number) {
  try {
    await api.deleteThread(id);
  } catch {
    /* already gone */
  }
  set((s) => ({ threads: s.threads.filter((t) => t.id !== id), openThread: s.openThread === id ? null : s.openThread }));
}

// ------------------------------------------------------------------ live events

export function connectEvents() {
  const es = new EventSource('/api/events');
  es.onopen = () => {
    set({ connected: true });
    void loadThreads();
    questionEvents.forEach((fn) => fn());
  };
  es.onerror = () => {
    set({ connected: false });
    // A stream that fails because the session ended: show the sign-in page.
    fetch('/api/auth/status')
      .then((r) => r.json())
      .then((st) => st.enabled && !st.signedIn && (es.close(), signalSignedOut()))
      .catch(() => {});
  };
  const on = (name: string, fn: (d: any) => void) =>
    es.addEventListener(name, (ev) => {
      const d = JSON.parse((ev as MessageEvent).data);
      fn(d);
      anyEvents.forEach((f) => f(name, d));
    });
  on('settings', (d: { key: string }) => settingsEvents.forEach((fn) => fn(d)));
  for (const n of ['organizations', 'activity', 'jobs']) on(n, () => {});
  on('presence', (d) =>
    set({
      agentOnline: !!d.agentOnline, agentModes: d.agentModes ?? null, applierOnline: !!d.applierOnline, applierMode: d.applierMode === 'agent' ? 'agent' : 'auto',
      installRunner: !!d.installRunner,
    }),
  );
  on('plans', (d: PlanEvent) => {
    recentPlanEvents.set(d.id, { at: Date.now(), ev: d });
    for (const [k, v] of recentPlanEvents) if (Date.now() - v.at > 60_000) recentPlanEvents.delete(k);
    onPlanEvent(d);
    planEvents.forEach((fn) => fn(d));
  });
  on('tools', (d) => toolEvents.forEach((fn) => fn(d)));
  // Too much happened while the connection was down to replay it event by event: reload what is shown.
  on('resync', () => {
    void loadThreads();
    Object.keys(state.listings).forEach((p) => void loadListing(p, { force: true }));
    questionEvents.forEach((fn) => fn());
  });
  on('index', (d: IndexStatus) => {
    const prev = state.index;
    set({ index: d });
    if (prev && prev.state !== 'idle' && d.state === 'idle') {
      // Totals just landed: pick up folder sizes.
      Object.keys(state.listings).forEach((p) => void loadListing(p, { force: true }));
      void loadRoots();
    }
  });
  on('thread', (t: ThreadSummary) => {
    set((s) => ({ threads: upsertThread(s.threads, t) }));
    if (t.id === state.openThread) markReadIfVisible(t.id);
  });
  on('thread_deleted', (d) =>
    set((s) => ({ threads: s.threads.filter((t) => t.id !== d.id), openThread: s.openThread === d.id ? null : s.openThread })),
  );
  on('pending', (list: PendingPath[]) => set({ pending: pendingMap(list) }));
  on('message', (d: { thread_id: number; message?: Message; update?: boolean }) => {
    if (!d.message) {
      // A card was added without its body: reload the open conversation.
      if (state.threadData[d.thread_id]) void loadThread(d.thread_id);
      return;
    }
    const m = d.message;
    set((s) => {
      const cur = s.threadData[d.thread_id];
      if (!cur) return {};
      // A status line that updates in place ("Applying plan…" -> "Applied plan…"): replace it.
      if (cur.some((x) => x.id === m.id)) return { threadData: { ...s.threadData, [d.thread_id]: cur.map((x) => (x.id === m.id ? m : x)) } };
      return { threadData: { ...s.threadData, [d.thread_id]: [...cur, m] } };
    });
    if (d.update) return;
    if (m.role === 'claude') {
      const visible = state.openThread === d.thread_id && state.claudeOpen && document.visibilityState === 'visible';
      if (!visible) {
        const t = state.threads.find((x) => x.id === d.thread_id);
        toast('Claude replied', {
          tone: 'claude',
          detail: t?.title ?? d.message.text.slice(0, 80),
          action: { label: 'Open', run: () => openThread(d.thread_id) },
        });
      }
    }
  });
  // Claude's work, step by step (agent.step: the background agent's runs, a task's, an interactive session's afs calls).
  on('agent_step', (d: { thread_id: number; steps: AgentStep[] }) =>
    set((s) => {
      const cur = s.threadSteps[d.thread_id] ?? [];
      const seen = new Set(cur.map((x) => x.n));
      return { threadSteps: { ...s.threadSteps, [d.thread_id]: [...cur, ...d.steps.filter((x) => !seen.has(x.n))].slice(-50) } };
    }),
  );
  on('thread_spend', (d: { thread_id: number; spend: SpendV1 }) => set((s) => ({ threadSpend: { ...s.threadSpend, [d.thread_id]: d.spend } })));
  on('refresh', (d: { dirs: string[] }) => refreshDirs(d.dirs));
  on('photos', (d: { kind: string; path?: string }) => photoEvents.forEach((fn) => fn(d)));
  on('questions', () => questionEvents.forEach((fn) => fn()));
  on('annotations', (d: { paths: string[] }) => {
    const loaded = new Set(Object.keys(state.listings));
    d.paths.filter((p) => loaded.has(p)).forEach((p) => void loadListing(p, { force: true }));
  });
  on('reindexed', (d: { path: string }) => refreshDirs([d.path]));
}

// ------------------------------------------------------------------ requests (actions)

export function requestRename(path: string) {
  set({ renaming: path, selection: new Set([path]), anchor: path, focus: path, menu: null });
}

export async function commitRename(path: string, newName: string) {
  set({ renaming: null });
  const name = newName.trim();
  if (!name || name === baseName(path)) return;
  if (name.includes('/')) return toast('Names cannot contain “/”', { tone: 'warn' });
  await sendMessage('', { type: 'rename', source: path, newName: name }, { mode: 'new', selection: [path] });
}

export const openSheet = (sheet: SheetState) => set({ sheet, menu: null });
export const closeOverlays = () => set({ menu: null, ctx: null, sheet: null, dialog: null, quickLook: null, annCard: null });

/** Ask Claude for summaries: of the selection, of every file in a folder, or of every folder in it. */
export async function requestSummary(mode: 'selected' | 'files' | 'folders', paths: string[], recursive: boolean, quiet = false) {
  if (!paths.length) return false;
  // A toast says it was asked (Details opens the conversation); the chat panel does not open by itself.
  void quiet;
  return sendMessage('', { type: 'summarize', mode, paths, recursive }, { mode: 'new', selection: paths });
}

export function setAnnView(patch: Partial<Pick<State, 'annShow' | 'annLine' | 'annOnly'>>) {
  if (patch.annShow != null) lsSet('afs.ann.show', patch.annShow);
  if (patch.annLine != null) lsSet('afs.ann.line', patch.annLine);
  set(patch);
}
