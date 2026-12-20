// Photos state: jobs, the open board, live progress, review and plans.
import { useSyncExternalStore } from 'react';
import { ApiError } from '../api';
import { getState as getMain, set as setMain, toast, openThread, subscribeMain } from '../store';
import { lsGet, lsSet } from '../util';
import { papi, type PBoard, type PCategory, type PHead, type PJob, type PPhoto, type PPlanRow, type PRecent, type PVision } from './papi';

export type PView = 'home' | 'board' | 'folder' | 'review' | 'duplicates' | 'search';

export interface FinishState {
  planId: string;
  threadId: number;
  files: number;
  photos: number;
  folders: number;
  dupFiles: number;
  dupBytes: number;
  dupTo: string;
  destinations: { name: string; files: number }[];
}

export interface PState {
  jobs: PJob[];
  jobsLoaded: boolean;
  jobId: number | null;
  view: PView;
  folderKey: string | null;
  board: PBoard | null;
  boardError: string | null;
  categories: PCategory[];
  head: PHead | null;
  flights: PRecent[];
  seq: number;
  vision: PVision | null;
  plans: PPlanRow[];
  planOpen: boolean;
  manageOpen: boolean;
  viewer: { items: PPhoto[]; index: number } | null;
  searchQ: string;
  searchMode: 'auto' | 'tags' | 'meaning';
  searchItems: PPhoto[] | null;
  searchUsed: 'tags' | 'meaning' | null;
  searchLoading: boolean;
  finish: FinishState | null;
  rev: number;
  selected: ReadonlySet<number>;
  focus: number | null;
}

let state: PState = {
  jobs: [],
  jobsLoaded: false,
  jobId: null,
  view: 'home',
  folderKey: null,
  board: null,
  boardError: null,
  categories: [],
  head: null,
  flights: [],
  seq: 0,
  vision: null,
  plans: [],
  planOpen: false,
  manageOpen: false,
  viewer: null,
  searchQ: '',
  searchMode: 'auto',
  searchItems: null,
  searchUsed: null,
  searchLoading: false,
  finish: null,
  rev: 0,
  selected: new Set(),
  focus: null,
};

const listeners = new Set<() => void>();
export const getP = () => state;
export function setP(patch: Partial<PState> | ((s: PState) => Partial<PState>)) {
  const p = typeof patch === 'function' ? patch(state) : patch;
  state = { ...state, ...p };
  listeners.forEach((l) => l());
}
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
export function useP<T>(sel: (s: PState) => T): T {
  return useSyncExternalStore(subscribe, () => sel(state));
}

export const ACTIVE = new Set(['queued', 'scanning', 'analyzing']);
export const isActive = (j: PJob | null | undefined) => !!j && ACTIVE.has(j.status);

const errText = (e: unknown) => (e instanceof ApiError ? e.message : 'Could not reach the server');

// ------------------------------------------------------------------ routing

function hashFor(s: PState): string {
  if (!s.jobId || s.view === 'home') return '#photos';
  if (s.view === 'folder' && s.folderKey) return `#photos/${s.jobId}/folder/${encodeURIComponent(s.folderKey)}`;
  if (s.view === 'board') return `#photos/${s.jobId}`;
  return `#photos/${s.jobId}/${s.view}`;
}

export function syncPhotosHash() {
  if (getMain().feature !== 'photos') return;
  const h = hashFor(state);
  if (location.hash !== h) history.replaceState(null, '', h);
  if (state.jobId) lsSet('afs.photos.job', state.jobId);
}

export function routeFromHash(hash: string) {
  const parts = hash.replace(/^#photos\/?/, '').split('/').filter(Boolean);
  if (!parts.length) return openPhotosHome(true);
  const id = Number(parts[0]);
  if (!Number.isInteger(id)) return openPhotosHome(true);
  const view = (parts[1] as PView) || 'board';
  if (view === 'folder' && parts[2]) return openJob(id, 'folder', decodeURIComponent(parts[2]));
  openJob(id, ['board', 'review', 'duplicates', 'search'].includes(view) ? view : 'board');
}

// ------------------------------------------------------------------ jobs

export async function loadJobs() {
  try {
    const r = await papi.jobs();
    setP({ jobs: r.jobs, jobsLoaded: true });
  } catch {
    setP({ jobsLoaded: true });
  }
}

export async function loadCategories() {
  try {
    const r = await papi.categories();
    setP({ categories: r.categories, head: r.head });
  } catch {
    /* the worker may still be warming up */
  }
}

/** Photos home: the folder picker, or the last board when one is remembered. */
export function openPhotosHome(explicit = false) {
  void loadJobs();
  void loadCategories();
  const last = lsGet<number | null>('afs.photos.job', null);
  if (!explicit && last && !state.jobId) return openJob(last);
  if (!explicit && state.jobId) return syncPhotosHash();
  setP({ view: 'home', viewer: null });
  syncPhotosHash();
}

export function openJob(id: number, view: PView = 'board', folderKey: string | null = null) {
  const switching = state.jobId !== id;
  setP({
    jobId: id,
    view,
    folderKey,
    viewer: null,
    selected: new Set(),
    focus: null,
    ...(switching ? { board: null, boardError: null, flights: [], seq: 0, plans: [], searchItems: null, searchQ: '', finish: null } : {}),
  });
  syncPhotosHash();
  if (switching) {
    void loadBoard();
    void loadPlans();
  }
  ensurePolling();
}

export function setView(view: PView, folderKey: string | null = null) {
  setP({ view, folderKey, selected: new Set(), focus: null });
  syncPhotosHash();
}

/** Analyse a folder (or a selection inside it) and open its board. */
export async function analyse(folder: string, selection?: string[]) {
  try {
    const r = await papi.createJob(folder, selection);
    setMain({ feature: 'photos' });
    lsSet('afs.feature', 'photos');
    await loadJobs();
    openJob(r.job.id);
    toast(r.job.status === 'queued' ? 'Analysis queued' : 'Analysing photos', { tone: 'ok', detail: folder });
  } catch (e) {
    toast(errText(e), { tone: 'warn' });
  }
}

export async function control(action: 'pause' | 'resume' | 'cancel') {
  if (!state.jobId) return;
  try {
    const r = await papi.control(state.jobId, action);
    applyJob(r.job);
    ensurePolling();
  } catch (e) {
    toast(errText(e), { tone: 'warn' });
  }
}

export async function forgetJob(id: number) {
  try {
    await papi.forget(id);
  } catch {
    /* already gone */
  }
  if (state.jobId === id) {
    setP({ jobId: null, board: null, view: 'home' });
    lsSet('afs.photos.job', null);
    syncPhotosHash();
  }
  void loadJobs();
}

function applyJob(job: PJob) {
  setP((s) => ({
    jobs: s.jobs.some((j) => j.id === job.id) ? s.jobs.map((j) => (j.id === job.id ? job : j)) : [job, ...s.jobs],
    board: s.board && s.board.job.id === job.id ? { ...s.board, job } : s.board,
  }));
}

let boardSeq = 0;
export async function loadBoard() {
  const id = state.jobId;
  if (!id) return;
  const seq = ++boardSeq;
  try {
    const b = await papi.board(id);
    if (seq !== boardSeq || state.jobId !== id) return;
    setP({ board: b, boardError: null, head: b.head });
    applyJob(b.job);
  } catch (e) {
    if (seq === boardSeq) setP({ boardError: errText(e) });
  }
}

export async function loadPlans() {
  const id = state.jobId;
  if (!id) return;
  try {
    const r = await papi.plans(id);
    if (state.jobId === id) setP({ plans: r.plans });
    checkFinish();
  } catch {
    /* ignore */
  }
}

// ------------------------------------------------------------------ live progress

let pollTimer: ReturnType<typeof setTimeout> | undefined;
let lastBoardAt = 0;

export function ensurePolling() {
  if (pollTimer) return;
  const tick = async () => {
    pollTimer = undefined;
    const id = state.jobId;
    const job = state.board?.job ?? state.jobs.find((j) => j.id === id);
    const visionBusy = state.vision && (state.vision.state === 'running' || state.vision.state === 'waiting');
    if (!id || getMain().feature !== 'photos' || (!isActive(job) && !visionBusy && job)) return;
    try {
      const r = await papi.progress(id, state.seq);
      if (state.jobId !== id) return;
      const wasActive = isActive(job);
      applyJob(r.job);
      setP((s) => ({
        flights: r.recent.length ? [...s.flights, ...r.recent].slice(-240) : s.flights,
        seq: Math.max(s.seq, r.seq),
        vision: r.vision,
      }));
      const now = Date.now();
      if ((wasActive && !isActive(r.job)) || now - lastBoardAt > 4000 || (visionBusy && r.vision?.state === 'done')) {
        lastBoardAt = now;
        void loadBoard();
        if (!isActive(r.job)) void loadJobs();
      }
    } catch {
      /* retry */
    }
    pollTimer = setTimeout(tick, 1000);
  };
  pollTimer = setTimeout(tick, 300);
}

export const takeFlights = (n: number): PRecent[] => {
  const out = state.flights.slice(0, n);
  if (out.length) setP((s) => ({ flights: s.flights.slice(out.length) }));
  return out;
};

// ------------------------------------------------------------------ labels, review, head

export async function assign(ids: number[], key: string | null, source: 'review' | 'move' = 'review') {
  if (!state.jobId || !ids.length) return false;
  try {
    const r = await papi.assign(state.jobId, ids, key, source);
    const name = state.categories.find((c) => c.key === key)?.name ?? 'Unsure';
    setP((s) => ({ head: r.head, rev: s.rev + 1, selected: new Set() }));
    toast(key ? `${ids.length === 1 ? 'Photo' : `${ids.length} photos`} ${source === 'move' ? 'moved to' : 'filed as'} ${name}` : 'Label removed', {
      tone: 'ok',
      detail: key ? 'Saved as a label. It trains the classifier.' : undefined,
      ms: 2600,
    });
    void loadBoard();
    void loadCategories();
    return true;
  } catch (e) {
    toast(errText(e), { tone: 'warn' });
    return false;
  }
}

/** Folder card menu: every photo in one folder moves to another (labels, so the classifier learns it too). */
export async function mergeFolder(from: string, to: string) {
  if (!state.jobId) return;
  const ids: number[] = [];
  try {
    for (let off = 0; off < 50_000; off += 500) {
      const r = await papi.photos(state.jobId, from, off, 500);
      ids.push(...r.items.map((p) => p.id));
      if (off + 500 >= r.total) break;
    }
  } catch (e) {
    toast(errText(e), { tone: 'warn' });
    return;
  }
  if (ids.length) await assign(ids, to, 'move');
}

/** Tile menu: keep this copy of a duplicate, or bring back a burst shot that was set aside. */
export async function notDuplicate(p: PPhoto) {
  if (!state.jobId) return;
  try {
    if (p.dup === 'extra') await papi.keep(state.jobId, p.id);
    else await papi.restore(state.jobId, [p.id]);
    toast(p.dup === 'extra' ? 'This copy is kept now' : 'Back with the other photos', { tone: 'ok', ms: 2400 });
    setP((s) => ({ rev: s.rev + 1 }));
    void loadBoard();
  } catch (e) {
    toast(errText(e), { tone: 'warn' });
  }
}

export async function acceptPage(ids: number[]) {
  if (!state.jobId || !ids.length) return;
  try {
    const r = await papi.accept(state.jobId, ids);
    setP((s) => ({ head: r.head, rev: s.rev + 1, selected: new Set() }));
    toast(`Accepted ${r.labelled} suggestion${r.labelled === 1 ? '' : 's'}`, { tone: 'ok', ms: 2600 });
    void loadBoard();
    void loadCategories();
  } catch (e) {
    toast(errText(e), { tone: 'warn' });
  }
}

export async function trainHead() {
  try {
    const head = await papi.train();
    setP((s) => ({ head, rev: s.rev + 1 }));
    toast('Classifier retrained', {
      tone: 'ok',
      detail: head.report ? `${head.report.n} labels · held-out accuracy ${Math.round(head.report.accuracy * 100)} %` : undefined,
    });
    void loadBoard();
  } catch (e) {
    toast(errText(e), { tone: 'warn' });
  }
}

export async function startVision(stop = false) {
  if (!state.jobId) return;
  try {
    const r = await papi.vision(state.jobId, stop);
    setP({ vision: r.vision });
    ensurePolling();
  } catch (e) {
    toast(errText(e), { tone: 'warn' });
  }
}

// ------------------------------------------------------------------ search

let searchSeq = 0;
let searchTimer: ReturnType<typeof setTimeout> | undefined;
export function setSearch(q: string, mode: PState['searchMode'] = state.searchMode, immediate = false) {
  setP({ searchQ: q, searchMode: mode });
  clearTimeout(searchTimer);
  if (!q.trim()) {
    setP({ searchItems: null, searchLoading: false, searchUsed: null });
    if (state.view === 'search') setView('board');
    return;
  }
  setP({ searchLoading: true });
  searchTimer = setTimeout(runSearch, immediate ? 0 : 350);
}

async function runSearch() {
  const id = state.jobId;
  const q = state.searchQ.trim();
  if (!id || !q) return;
  const seq = ++searchSeq;
  try {
    const r = await papi.search(id, q, state.searchMode);
    if (seq !== searchSeq) return;
    setP({ searchItems: r.items, searchUsed: r.mode, searchLoading: false });
    if (state.view !== 'search') setView('search');
  } catch (e) {
    if (seq === searchSeq) {
      setP({ searchItems: [], searchLoading: false });
      toast(errText(e), { tone: 'warn' });
    }
  }
}

// ------------------------------------------------------------------ the finish moment

const seenFinish = new Set<string>(lsGet<string[]>('afs.photos.finished', []));

/** When the thread for this board's latest plan turns done, play the finish moment once. */
export function checkFinish() {
  const main = getMain();
  for (const p of state.plans) {
    if (!p.thread_id || seenFinish.has(p.id)) continue;
    const t = main.threads.find((x) => x.id === p.thread_id);
    if (t?.status !== 'done') continue;
    seenFinish.add(p.id);
    lsSet('afs.photos.finished', [...seenFinish].slice(-200));
    const s = p.summary;
    setP({
      finish: {
        planId: p.id,
        threadId: p.thread_id,
        files: s.moves,
        photos: s.photos,
        folders: s.folders,
        dupFiles: s.duplicates.files,
        dupBytes: s.duplicates.bytes,
        dupTo: s.duplicates.to,
        destinations: s.destinations.map((d) => ({ name: d.name, files: d.files })),
      },
    });
    return;
  }
}

export function openPlanThread(threadId: number) {
  openThread(threadId);
}

// Threads arrive over the shared event stream; watch them for plan threads turning done.
let lastThreads: unknown = null;
subscribeMain(() => {
  const m = getMain();
  if (m.threads !== lastThreads) {
    lastThreads = m.threads;
    if (state.plans.some((p) => p.thread_id)) checkFinish();
  }
});
