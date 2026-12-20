// The new shell's own state (WP-S1): which view the main surface shows, the inspector, the palette, Activity,
// and the server's organizations and activity feed. Files, selection, threads and toasts stay in ../store.ts,
// shared with the v1 shell, so both shells drive the same API the same way.
//
// Routes (the hash): "#/some/folder" browses a folder (as in v1); "#!home", "#!activity", "#!org/<id>[/<stage>]",
// "#!settings/<section>" are the new views. An extension adds a view with registerView() (shell/views.ts).
import { useSyncExternalStore } from 'react';
import { anyEvents, getState as getMain, navigate, planEvents, set as setMain, toast, toolEvents } from '../store';
import { lsGet, lsSet } from '../util';

export type StageKey = 'understand' | 'clarify' | 'propose' | 'refine' | 'apply' | 'done';
export type Route =
  | { view: 'home' }
  | { view: 'browse' }
  | { view: 'org'; id: string; stage?: StageKey }
  | { view: 'settings'; section: string }
  | { view: string; [k: string]: unknown };

export interface StatusLine {
  tone: 'ok' | 'warn' | 'danger' | 'info' | 'run' | 'claude' | 'neutral';
  text: string;
  ring: number | null;
  running: boolean;
  needs_you: boolean;
  since?: number;
  undo?: boolean;
  questions?: number;
}
export interface Section {
  lens: 'files' | 'photos';
  folder: string;
  source: { kind: 'photos_job' | 'files_run'; id: number } | null;
  phase: string;
  detail: string | null;
  questions: number;
  pending: number;
  progress: { done: number | null; total: number | null; rate?: number | null; eta_s?: number | null } | null;
  heartbeat_at: number | null;
}
export interface Organization {
  id: string;
  title: string;
  scope: { folders: string[] };
  lenses: ('files' | 'photos')[];
  sections: Section[];
  stage: StageKey;
  state: string;
  previous_state: string | null;
  status: StatusLine;
  progress: { done: number | null; total: number | null; rate?: number | null; eta_s?: number | null } | null;
  heartbeat_at: number | null;
  questions_open: number;
  answers: { question: number; value: unknown; state: string; at: number }[];
  assumptions: unknown[];
  revisions: { n: number; at: number; by: string; plan_id: string | null; counts: Record<string, number> | null; summary: string | null }[];
  comments: { id: string; node: string | null; label?: string | null; text: string; at: number; state: 'pending' | 'sent' | 'resolved'; revision: number | null; resolution?: string }[];
  edits: unknown[];
  plans: { id: string; section: string; state: string; counts?: Record<string, number> | null; ops?: number }[];
  history: { plans: { id: string; state: string }[]; state: string; at: number }[];
  plan_id: string | null;
  thread_id: number | null;
  detail: string | null;
  error: string | null;
  origin: string;
  stale: { since: number; changed: number | null } | null;
  created_at: number;
  updated_at: number;
  archived_at: number | null;
  /** The agent work queue's line (Claude-first wave 2): what Claude is doing or waiting for here, when it was started. */
  claude?: { state: string; line: string | null; current: { kind: string; title: string; state: string; waiting: string | null } | null } | null;
}
export interface ActivityEntry {
  id: string;
  kind: 'organization' | 'plan' | 'install' | 'job' | 'connection';
  title: string;
  status: string;
  tone: StatusLine['tone'];
  at: number;
  progress?: { done: number | null; total: number | null; percent?: number; rate?: number | null; eta_s?: number | null } | null;
  organization_id?: string;
  plan_id?: string;
  install_id?: number;
  job_id?: number;
  integration_id?: string;
  thread_id?: number | null;
  stage?: string;
  state?: string;
  since?: number | null;
  questions?: number;
  undoable?: boolean;
  undo_online?: boolean;
  skipped?: number;
  problems?: string[];
  waiting?: string | null;
  actions: string[];
}
export interface Activity {
  now: ActivityEntry[];
  needs_you: ActivityEntry[];
  history: ActivityEntry[];
  next_before: number | null;
  summary: { running: number; needs_you: number; failed: number; ring: number | null; line: string };
  at: number;
}

export interface V2State {
  route: Route;
  inspectorOpen: boolean;
  sidebarCollapsed: boolean;
  paletteOpen: boolean;
  activityOpen: boolean;
  activityTab: 'now' | 'needs' | 'history';
  orgs: Organization[];
  orgsLoaded: boolean;
  activity: Activity | null;
  /** The phone layout (< 760 px): bottom tabs and sheets. */
  narrow: boolean;
  /** The inspector as a sheet on narrow screens. */
  inspectorSheet: boolean;
  navOpen: boolean;
}

const mqNarrow = typeof window !== 'undefined' ? window.matchMedia('(max-width: 760px)') : null;

export function parseHash(h = location.hash): Route {
  if (h.startsWith('#!')) {
    const [view, ...rest] = decodeURIComponent(h.slice(2)).split('/');
    if (view === 'org' && rest[0]) return { view: 'org', id: rest[0], stage: (rest[1] as StageKey) || undefined };
    if (view === 'settings') return { view: 'settings', section: rest[0] || 'general' };
    if (view) return { view, rest: rest.join('/') };
  }
  if (h.startsWith('#/') && h.length > 2) return { view: 'browse' };
  return { view: 'home' };
}
export function routeHash(r: Route): string {
  if (r.view === 'browse') return '#' + encodeURI(getMain().cwd);
  if (r.view === 'org') return `#!org/${r.id}${r.stage ? '/' + r.stage : ''}`;
  if (r.view === 'settings') return `#!settings/${(r as { section: string }).section}`;
  return '#!' + r.view;
}

let state: V2State = {
  route: parseHash(),
  inspectorOpen: lsGet('afs.v2.inspector', true),
  sidebarCollapsed: lsGet('afs.v2.sidebar.collapsed', false),
  paletteOpen: false,
  activityOpen: false,
  activityTab: 'now',
  orgs: [],
  orgsLoaded: false,
  activity: null,
  narrow: !!mqNarrow?.matches,
  inspectorSheet: false,
  navOpen: false,
};
const subs = new Set<() => void>();
export const getV2 = () => state;
export function setV2(patch: Partial<V2State> | ((s: V2State) => Partial<V2State>)) {
  const p = typeof patch === 'function' ? patch(state) : patch;
  state = { ...state, ...p };
  subs.forEach((f) => f());
}
const subscribe = (f: () => void) => {
  subs.add(f);
  return () => subs.delete(f);
};
export function useV2<T>(sel: (s: V2State) => T): T {
  return useSyncExternalStore(subscribe, () => sel(state));
}
mqNarrow?.addEventListener('change', (e) => setV2({ narrow: e.matches, navOpen: false }));

// ------------------------------------------------------------------ navigation

/** Go to a view (pushes a history entry; Back works). Browsing a folder goes through the files store. */
let beforeSettings: Route | null = null;
/** Where Settings' "Back to the app" returns: the last view that wasn't Settings. */
export const routeBeforeSettings = () => beforeSettings;
export function go(r: Route, opts: { replace?: boolean } = {}) {
  if (r.view === 'settings' && state.route.view !== 'settings') beforeSettings = state.route;
  setV2({ route: r, paletteOpen: false, activityOpen: false, navOpen: false });
  if (r.view === 'browse') return;
  const h = routeHash(r);
  if (location.hash !== h) {
    if (opts.replace) history.replaceState(null, '', h);
    else history.pushState(null, '', h);
  }
}
/** Browse a folder (and select something in it). */
export function browse(path: string, select?: string[]) {
  setMain({ feature: 'files' });
  setV2({ route: { view: 'browse' }, paletteOpen: false, activityOpen: false, navOpen: false });
  navigate(path, { select });
}
export function setInspector(open: boolean) {
  lsSet('afs.v2.inspector', open);
  setV2({ inspectorOpen: open });
}
export function setSidebarCollapsed(v: boolean) {
  lsSet('afs.v2.sidebar.collapsed', v);
  setV2({ sidebarCollapsed: v });
}

// ------------------------------------------------------------------ organizations and activity (from the server)

async function getJson<T>(url: string): Promise<T> {
  const r = await fetch(url);
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
  return d as T;
}
async function postJson<T>(url: string, body: unknown = {}): Promise<T> {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(d.error || `HTTP ${r.status}`), { status: r.status, data: d });
  return d as T;
}

let orgTimer: ReturnType<typeof setTimeout> | undefined;
export async function loadOrgs() {
  try {
    const d = await getJson<{ organizations: Organization[] }>('/api/v1/organizations');
    setV2({ orgs: d.organizations, orgsLoaded: true });
  } catch {
    setV2({ orgsLoaded: true });
  }
}
let actTimer: ReturnType<typeof setTimeout> | undefined;
export async function loadActivity() {
  try {
    setV2({ activity: await getJson<Activity>('/api/v1/activity') });
  } catch {
    /* kept as it was; the next event retries */
  }
}
/** Refresh soon (coalesced): an organization, plan, install or job changed. */
export function refreshSoon(ms = 250) {
  clearTimeout(orgTimer);
  orgTimer = setTimeout(() => void loadOrgs(), ms);
  clearTimeout(actTimer);
  actTimer = setTimeout(() => void loadActivity(), ms + 50);
}

let started = false;
/** Follow the server: events move organizations and Activity; a slow poll keeps "Not responding" honest. */
export function startFollowing() {
  if (started) return;
  started = true;
  void loadOrgs();
  void loadActivity();
  anyEvents.add((name) => {
    if (name === 'organizations' || name === 'plans' || name === 'tools' || name === 'integrations' || name === 'org_progress') refreshSoon(name === 'org_progress' ? 600 : 200);
  });
  planEvents.add(() => refreshSoon());
  toolEvents.add(() => refreshSoon());
  // Running work reports through events; a silent one only shows as silent after a look (Not responding).
  setInterval(() => {
    const running = state.orgs.some((o) => o.status.running) || (state.activity?.summary.running ?? 0) > 0;
    if (running || state.activityOpen) refreshSoon(0);
  }, 5000);
  setInterval(() => refreshSoon(0), 30_000);
}

export const orgById = (id: string) => state.orgs.find((o) => o.id === id) ?? null;

/** Start organizing (or resume the folder's organization) and open it. Read-only until approved. */
export async function organize(folders: string[], lens: 'auto' | 'files' | 'photos' | 'both' = 'auto') {
  try {
    const d = await postJson<{ organization: Organization; resumed: boolean }>('/api/v1/organizations', { folders, lens });
    setV2((s) => ({ orgs: [d.organization, ...s.orgs.filter((o) => o.id !== d.organization.id)] }));
    go({ view: 'org', id: d.organization.id });
    if (d.resumed) toast(`Resumed “${d.organization.title}”`, { tone: 'info', detail: 'One organization per folder: this is where you left it.' });
    refreshSoon();
    return d.organization;
  } catch (e) {
    toast('Couldn’t start organizing', { tone: 'warn', detail: e instanceof Error ? e.message : String(e) });
    return null;
  }
}

/** An action on an organization (answer, approve, undo, look-again, archive, pause, resume, revise). */
export async function orgAction(id: string, action: string, body: unknown = {}) {
  try {
    const d = await postJson<{ organization: Organization }>(`/api/v1/organizations/${id}/${action}`, body);
    setV2((s) => ({ orgs: s.orgs.map((o) => (o.id === id ? d.organization : o)).filter((o) => o.state !== 'archived') }));
    refreshSoon();
    return d;
  } catch (e) {
    toast(ACTION_FAIL[action] ?? 'That didn’t work', { tone: 'warn', detail: e instanceof Error ? e.message : String(e) });
    return null;
  }
}
const ACTION_FAIL: Record<string, string> = {
  approve: 'Couldn’t approve',
  undo: 'Couldn’t undo',
  'look-again': 'Couldn’t look again',
  archive: 'Couldn’t archive',
  pause: 'Couldn’t pause',
  resume: 'Couldn’t resume',
  stop: 'Couldn’t stop it',
  restore: 'Couldn’t go back to that revision',
  revise: 'Couldn’t send the notes',
};
