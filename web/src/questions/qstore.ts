// The question stack: one decision per card. Questions and learned rules live in the worker.
import { useSyncExternalStore } from 'react';
import { ApiError } from '../api';
import { signalSignedOut } from '../auth';
import { toast } from '../store';

export interface QOption {
  value: string;
  label: string;
  hint?: string | null;
  disabled?: boolean;
}

export interface Question {
  id: number;
  key: string;
  source: 'files' | 'photos' | 'agent' | 'behaviour';
  organizer: 'files' | 'photos' | 'claude';
  template: string;
  folder: string | null;
  job_id: number | null;
  run_id: number | null;
  thread_id: number | null;
  type: 'single' | 'multi' | 'yesno' | 'text' | 'name';
  prompt: string;
  why: string | null;
  consequence: string | null;
  about: { path: string; sha1?: string; id?: number; label?: string; size?: number }[];
  options: QOption[];
  proposed: string | null;
  similar: boolean;
  n: number;
  state: 'open' | 'answered' | 'skipped' | 'unsure' | 'stale';
  answer: { value: unknown; similar: boolean; state: string } | null;
  score: number;
}

export interface Rule {
  id: number;
  organizer: string;
  scope: 'global' | 'folder';
  folder: string | null;
  key: string;
  text: string;
  provenance: 'explicit' | 'inferred';
  created_at: number;
}

export interface QContext {
  organizer?: 'files' | 'photos';
  folder?: string;
  job?: number;
}

interface Done {
  q: Question;
  kind: 'answer' | 'skip' | 'unsure';
}

export interface QState {
  open: boolean;
  ctx: QContext;
  items: Question[];
  idx: number;
  loading: boolean;
  error: string | null;
  done: Done[];
  counts: { open: number; files: number; photos: number; agent: number };
  more: boolean; // the owner chose "keep going" past the session cap
  busy: boolean;
}

export const SESSION_CAP = 12;
const SKEY = 'afs.q.session';

let state: QState = { open: false, ctx: {}, items: [], idx: 0, loading: false, error: null, done: [], counts: { open: 0, files: 0, photos: 0, agent: 0 }, more: false, busy: false };
const listeners = new Set<() => void>();
export const getQ = () => state;
function setQ(p: Partial<QState>) {
  state = { ...state, ...p };
  listeners.forEach((l) => l());
}
export function useQ<T>(sel: (s: QState) => T): T {
  return useSyncExternalStore(
    (l) => (listeners.add(l), () => listeners.delete(l)),
    () => sel(state),
  );
}

/** Answers given in this browser session (the cap counts across stacks). */
export function sessionCount(): number {
  try {
    return Number(sessionStorage.getItem(SKEY) || 0);
  } catch {
    return 0;
  }
}
function bumpSession(d: number) {
  try {
    sessionStorage.setItem(SKEY, String(Math.max(0, sessionCount() + d)));
  } catch {
    /* private mode */
  }
}

export async function qreq<T>(method: string, url: string, body?: unknown): Promise<T> {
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
const msg = (e: unknown) => (e instanceof ApiError ? e.message : 'Could not reach the server');

export async function refreshCounts() {
  try {
    setQ({ counts: await qreq('GET', '/api/questions/count') });
  } catch {
    /* the badge just stays as it was */
  }
}

function query(ctx: QContext) {
  const p = new URLSearchParams();
  if (ctx.organizer) p.set('organizer', ctx.organizer);
  if (ctx.folder) p.set('folder', ctx.folder);
  if (ctx.job != null) p.set('job', String(ctx.job));
  p.set('limit', String(SESSION_CAP));
  return p.toString();
}

export async function primeJob(job: number) {
  try {
    await qreq('GET', `/api/questions?organizer=photos&job=${job}&limit=1`);
  } catch {
    /* the classifier may not be ready yet */
  }
  void refreshCounts();
}

/**
 * The new shell has no global question stack (WP-Q1): questions are asked at Clarify. It sets `route` (open the
 * organization's Clarify page for that folder or job instead) and `hideBadge` (no "?" badge anywhere).
 */
export const qHooks: { route?: (ctx: QContext) => boolean; hideBadge?: boolean } = {};

export async function openQuestions(ctx: QContext = {}) {
  if (qHooks.route?.(ctx)) return;
  setQ({ open: true, ctx, items: [], idx: 0, loading: true, error: null, done: [], more: false });
  await load();
}

async function load() {
  try {
    const r = await qreq<{ questions: Question[]; open: number }>('GET', '/api/questions?' + query(state.ctx));
    setQ({ items: r.questions, idx: 0, loading: false });
  } catch (e) {
    setQ({ loading: false, error: msg(e) });
  }
  void refreshCounts();
}

export function closeQuestions() {
  setQ({ open: false });
}

export function keepGoing() {
  setQ({ more: true });
}

/** Called after an answer that changes cards or the photo board. */
export const afterAnswer = new Set<(q: Question, effects: Record<string, unknown>) => void>();

async function act(q: Question, kind: Done['kind'], body: Record<string, unknown> = {}) {
  if (state.busy) return;
  setQ({ busy: true });
  try {
    const path = kind === 'answer' ? 'answer' : kind;
    const r = await qreq<{ question: Question; effects: Record<string, unknown> }>('POST', `/api/questions/${q.id}/${path}`, body);
    bumpSession(1);
    setQ({ done: [...state.done, { q, kind }], idx: state.idx + 1, busy: false });
    afterAnswer.forEach((fn) => fn(r.question, r.effects || {}));
    void refreshCounts();
  } catch (e) {
    setQ({ busy: false });
    toast(msg(e), { tone: 'warn' });
  }
}

export const answer = (q: Question, value: unknown, similar = false) => act(q, 'answer', { value, similar });
export const skip = (q: Question) => act(q, 'skip');
export const unsure = (q: Question) => act(q, 'unsure');

export async function undoLast() {
  const last = state.done[state.done.length - 1];
  if (!last || state.busy) return;
  setQ({ busy: true });
  try {
    const r = await qreq<{ question: Question }>('POST', `/api/questions/${last.q.id}/undo`, {});
    bumpSession(-1);
    const items = [...state.items];
    const at = Math.max(0, state.idx - 1);
    items[at] = r.question;
    setQ({ done: state.done.slice(0, -1), items, idx: at, busy: false });
    afterAnswer.forEach((fn) => fn(r.question, { replan: true, undone: true }));
    void refreshCounts();
  } catch (e) {
    setQ({ busy: false });
    toast(msg(e), { tone: 'warn' });
  }
}

// ------------------------------------------------------------------ rules ("What I've learned")

export async function listRules(): Promise<Rule[]> {
  return (await qreq<{ rules: Rule[] }>('GET', '/api/rules')).rules;
}

export async function forgetRule(id: number) {
  try {
    await qreq('DELETE', `/api/rules/${id}`);
    toast('Forgotten. The suggestions are recalculated.', { tone: 'ok' });
    afterAnswer.forEach((fn) => fn({ organizer: 'files' } as Question, { replan: true }));
    return true;
  } catch (e) {
    toast(msg(e), { tone: 'warn' });
    return false;
  }
}

export async function resetRules() {
  try {
    const r = await qreq<{ forgotten: number }>('POST', '/api/rules/reset', {});
    toast(`Forgot ${r.forgotten} learned rule${r.forgotten === 1 ? '' : 's'}`, { tone: 'ok' });
    afterAnswer.forEach((fn) => fn({ organizer: 'files' } as Question, { replan: true }));
    return true;
  } catch (e) {
    toast(msg(e), { tone: 'warn' });
    return false;
  }
}
