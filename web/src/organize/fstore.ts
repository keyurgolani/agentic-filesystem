// Files organizer state: one folder's analysis run and its suggestion cards.
import { useSyncExternalStore } from 'react';
import { ApiError } from '../api';
import { signalSignedOut } from '../auth';
import { getState as getMain, set as setMain, toast } from '../store';
import { lsSet } from '../util';
import { refreshCounts } from '../questions/qstore';
import { nudgeOrganizers } from './ostatus';

export type CardType = 'duplicates' | 'dupfolders' | 'contained' | 'archive' | 'wrappers' | 'junk' | 'empty' | 'devjunk' | 'loose' | 'versions' | 'structure' | 'related';

export interface OrgCard {
  id: string;
  type: CardType;
  icon: string;
  title: string;
  effect: string;
  bytes: number;
  count: number;
  why: string;
  items: unknown[];
  state: 'open' | 'accepted' | 'dismissed';
  ops_count: number;
  clash_count?: number;
  clashes?: { src: string; dst: string }[];
  choices?: { key: string; value: string; options: [string, string][]; disabled?: string[] };
  dismissed_before?: boolean;
  usual?: boolean;
  rules?: { id: number; text: string; provenance: 'explicit' | 'inferred' }[];
  trustworthy_dates?: boolean;
  ops?: { op: string; src?: string; dst?: string; path?: string; size?: number }[];
}

export interface OrgRun {
  id: number;
  folder: string;
  status: 'queued' | 'running' | 'done' | 'error';
  created_at: number;
  updated_at: number;
  error: string | null;
  options?: { dev?: boolean; structure?: boolean };
  /** The analysis stage: protections, scanning (files, dirs, units so far), hashing (done of total), suggestions (step). */
  progress: { phase: string; files?: number; dirs?: number; units?: number; bytes?: number; done?: number; total?: number; hashed?: number; step?: string; at?: number } | null;
  result: {
    folder: string;
    stats: { files: number; dirs: number; bytes: number; hashed_bytes: number; unhashed: number; skipped: string[] };
    units?: { path: string; kind: string }[];
    syncthing?: string[];
    scope?: { id: number; value: 'frozen' | 'working'; text: string } | null;
    rules_used?: number;
    cards: OrgCard[];
    seconds?: number;
  } | null;
}

export interface OrgPlan {
  id: string;
  organizer: string;
  title: string;
  folder: string;
  counts: Record<string, number>;
  summary: { cards: { id: string; title: string; type: string; ops: number; effect: string }[]; moves: number; recycled: number; freed: number; mkdirs: number; warnings?: string[] };
  text: string;
  ops_preview: { op: string; src?: string; dst?: string; path?: string; size?: number; card?: string }[];
}

export interface FState {
  folder: string | null;
  run: OrgRun | null;
  error: string | null;
  preview: OrgCard | null;
  planOpen: boolean;
}

let state: FState = { folder: null, run: null, error: null, preview: null, planOpen: false };
const listeners = new Set<() => void>();
export const getF = () => state;
export function setF(p: Partial<FState>) {
  state = { ...state, ...p };
  listeners.forEach((l) => l());
}
export function useF<T>(sel: (s: FState) => T): T {
  return useSyncExternalStore(
    (l) => (listeners.add(l), () => listeners.delete(l)),
    () => sel(state),
  );
}

export async function oreq<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  if (res.status === 401 && res.headers.get('x-afs-auth') === 'required') signalSignedOut();
  if (!res.ok) throw new ApiError(res.status, data?.error || `${res.status} ${res.statusText}`);
  return data as T;
}

const err = (e: unknown) => (e instanceof ApiError ? e.message : 'Could not reach the server');

let poll: ReturnType<typeof setTimeout> | undefined;
function watch(id: number) {
  clearTimeout(poll);
  const tick = async () => {
    try {
      const r = await oreq<{ run: OrgRun }>('GET', `/api/organize/runs/${id}`);
      if (getF().run?.id !== id && getF().run) return;
      const was = getF().run?.status;
      setF({ run: r.run });
      if (was !== r.run.status) nudgeOrganizers(); // the sidebar shows the same run
      if (r.run.status === 'queued' || r.run.status === 'running') poll = setTimeout(tick, 900);
      else void refreshCounts(); // a finished analysis may have asked new questions
    } catch (e) {
      setF({ error: err(e) });
    }
  };
  poll = setTimeout(tick, 300);
}

/** Follow the open run again (after an answer or a forgotten rule re-queued it). */
export async function refreshRun() {
  const run = getF().run;
  if (!run) return;
  try {
    const r = await oreq<{ run: OrgRun }>('GET', `/api/organize/runs/${run.id}`);
    setF({ run: r.run });
    watch(r.run.id);
  } catch (e) {
    setF({ error: err(e) });
  }
}

/** Open the Files organizer on a folder: the latest analysis, or a fresh one. */
export async function openFilesOrganizerImpl(folder: string, fresh = false, dev?: boolean, structure?: boolean) {
  setMain({ feature: 'organize', sidebarOpen: false, menu: null, ctx: null });
  lsSet('afs.feature', 'organize');
  setF({ folder, error: null, preview: null, planOpen: false, run: getF().folder === folder ? getF().run : null });
  history.replaceState(null, '', '#organize' + encodeURI(folder));
  try {
    let run: OrgRun | null = null;
    if (!fresh) run = (await oreq<{ run: OrgRun | null }>('GET', `/api/organize/latest?folder=${encodeURIComponent(folder)}`)).run;
    const wantDev = dev ?? (getF().folder === folder ? !!getF().run?.options?.dev : false);
    const wantStructure = structure ?? (getF().folder === folder ? !!getF().run?.options?.structure : false);
    if (!run || run.status === 'error' || Date.now() - run.updated_at > 6 * 3600_000)
      run = (await oreq<{ run: OrgRun }>('POST', '/api/organize/analyze', { folder, dev: wantDev, structure: wantStructure })).run;
    setF({ run });
    nudgeOrganizers();
    watch(run.id);
  } catch (e) {
    setF({ error: err(e) });
  }
}

export async function setCard(card: OrgCard, patch: { state?: OrgCard['state']; choice?: string }) {
  const run = getF().run;
  if (!run) return;
  try {
    const r = await oreq<{ run: OrgRun }>('POST', `/api/organize/runs/${run.id}/cards/${card.id}`, patch);
    setF({ run: r.run });
  } catch (e) {
    toast(err(e), { tone: 'warn' });
  }
}

export async function previewCard(card: OrgCard) {
  const run = getF().run;
  if (!run) return;
  try {
    const r = await oreq<{ card: OrgCard }>('GET', `/api/organize/runs/${run.id}/cards/${card.id}`);
    setF({ preview: r.card });
  } catch (e) {
    toast(err(e), { tone: 'warn' });
  }
}

export function backToFolder() {
  const f = getF().folder;
  setMain({ feature: 'files' });
  lsSet('afs.feature', 'files');
  if (f) location.hash = '#' + encodeURI(f);
  void getMain;
}

export const openFilesOrganizer = (folder: string) => openFilesOrganizerImpl(folder);
