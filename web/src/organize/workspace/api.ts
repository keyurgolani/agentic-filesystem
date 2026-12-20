// The organize workspace's data (redesign wave 2): the Photos lens reads its proposal, Understand page, events,
// duplicates, facets and schemes from the worker (proxied at /api/photos/jobs/:job/...); questions and the state
// machine are the organization's (/api/v1/organizations/:id/...). Every change persists at once (the "Saved"
// indicator counts the writes in flight) and every view refetches when the server says something changed.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { anyEvents, toast } from '../../store';
import { refreshSoon, setV2, type Organization } from '../../shell/v2store';

// ------------------------------------------------------------------ types (worker: photo_org.py)

export interface TreeN {
  id: string;
  name: string;
  kind: string;
  count: number;
  bytes?: number;
  samples?: string[];
  new?: boolean;
  event?: string;
  type?: string;
  category?: string;
  detail?: string;
  loose?: number;
  children?: TreeN[];
}
export interface Place {
  city: string;
  admin1?: string | null;
  cc?: string | null;
  country?: string | null;
  source?: string;
}
export interface EventSum {
  id: string;
  sig: string;
  name: string;
  folder: string;
  title: string | null;
  type: 'trip' | 'outing' | 'occasion' | 'day';
  count: number;
  start: string;
  end: string;
  days: number;
  place: (Place & { cities?: string[] }) | null;
  away_km: number | null;
  people_share: number;
  occasion: string | null;
  confidence: number;
  name_source: 'place' | 'occasion' | 'dates' | 'llm' | 'you';
  samples: string[];
}
export interface Assumption {
  key: string;
  icon: string;
  text: string;
  value: unknown;
  options: [unknown, string][];
}
export interface Totals {
  moves: number;
  photos_moving: number;
  new_folders: number;
  recycle: number;
  recycle_bytes: number;
  left: number;
  in_place: number;
}
export interface Level {
  facet: string;
  granularity?: string;
  otherwise?: string;
  group?: string;
  by_year?: boolean;
  threshold?: number;
  missing?: string;
  name?: string;
}
export interface Proposal {
  job_id: number;
  folder: string;
  photos: number;
  scheme: string;
  levels: Level[];
  options: Record<string, unknown>;
  tree: TreeN;
  before: TreeN;
  events: EventSum[];
  everyday: number;
  in_events: number;
  unsure: number;
  totals: Totals;
  assumptions: Assumption[];
  choices: { screenshots: string; shoots: string };
  warnings: { level: number; text: string; events: string[] }[];
  home: Place | null;
  places_installed: boolean;
  dupes: { groups: number; stacks: number; recycle: number; freed: number };
  ms: number;
}
export interface Card {
  id: number;
  sha1: string;
  name: string;
  path?: string;
  size?: number;
  aspect?: number;
  taken?: string | null;
  camera?: string | null;
  category?: string;
  tags?: string[];
  badges?: string[];
  decision?: 'keep' | 'recycle';
  by_you?: boolean;
  note?: string;
  top?: boolean;
}
export interface EventDetail {
  event: EventSum;
  grouped: boolean;
  groups: { category: string; name: string; count: number; photos: Card[] }[];
  why: string;
  neighbours: EventSum[];
}
export interface Step {
  key: string;
  title: string;
  detail: string;
  state: 'done' | 'running' | 'waiting' | 'paused';
  done?: number | null;
  total?: number | null;
  rate?: number | null;
  eta_s?: number | null;
  waiting?: string | null;
}
export interface Offer {
  key: 'vision';
  on: boolean;
  available: boolean;
  count: number;
  seconds: number;
  model: string;
  state?: string | null;
  done?: number | null;
  total?: number | null;
  waiting?: string | null;
}
export interface Understanding {
  state: string;
  phase: string | null;
  progress: { done: number; total: number; rate: number | null; eta_s: number | null } | null;
  steps: Step[];
  strip: { sha1: string; label: string }[];
  seq: number;
  findings: { key: string; icon: string; title: string; text: string; samples: string[]; at: number }[];
  left_out: { small: number; owned: { path: string; label: string }[]; hidden: number; system_files: number };
  offers: Offer[];
  questions_saved: number;
  places_installed: boolean;
  located: number;
  ocr_installed?: boolean;
  ocr_candidates?: number;
  ocr_read?: number;
}
export interface QOpt {
  value: unknown;
  label: string;
  hint?: string | null;
  disabled?: boolean | string;
}
export interface Question {
  id: number;
  template: string;
  organizer: string;
  type: 'single' | 'multi' | 'yesno' | 'text' | 'name';
  prompt: string;
  why?: string | null;
  consequence?: string | null;
  about: { path: string; sha1?: string; id?: number; label?: string; size?: number }[];
  options: QOpt[];
  proposed: unknown;
  n: number;
  state: string;
  answer?: { value: unknown; state: string } | null;
  meta: Record<string, unknown>;
  section?: string;
  folder?: string | null;
}
export interface ClarifySet {
  questions: Question[];
  assumed: Question[];
  answered: Question[];
  max: number;
}
export interface DupMember extends Card {
  decision: 'keep' | 'recycle';
}
export interface DupGroup {
  sig: string;
  kind: 'exact' | 'near' | 'burst' | 'similar' | 'screen_copy';
  mode: string;
  best?: number;
  top?: number;
  keep: number[];
  recycle: number[];
  bytes: number;
  by_you: boolean;
  members: DupMember[];
  frees?: number;
  frees_if_one?: number;
  span_s?: number;
}
export interface Dupes {
  groups: DupGroup[];
  stacks: DupGroup[];
  not_dupes: { a: { id: number; sha1: string; name: string } | null; b: { id: number; sha1: string; name: string } | null; sha1s: string[] }[];
  summary: { photos: number; after: number; recycle: number; freed: number; by_rules: number; by_you: number; groups: number; stacks: number; exact: number; near: number; screen_copies?: number; best_all_frees: number };
  rules: string[];
}
export interface Facet {
  key: string;
  title: string;
  total: number;
  summary: string;
  note?: string | null;
  rows: { label: string; count: number; samples: string[]; event?: string; type?: string }[];
  extra?: Record<string, unknown>;
}
export interface Scheme {
  id: string;
  title: string;
  why: string;
  /** model: worded by the local model from the facet numbers (explain_schemes); rules: the rule-based line. */
  why_by?: 'model' | 'rules' | 'claude';
  by?: 'claude';
  sample: string[];
  fit: { value: number; label: string };
  available: boolean;
  levels: Level[] | null;
  options: Record<string, unknown>;
  default: boolean;
}

// ------------------------------------------------------------------ helpers

export const thumb = (sha1: string) => `/api/photos/thumb/${sha1}`;
export const jobOf = (o: Organization) => o.sections.find((s) => s.lens === 'photos' && s.source?.kind === 'photos_job')?.source?.id ?? null;
export const fmtBytes = (n: number) => {
  let v = n;
  for (const u of ['B', 'KB', 'MB', 'GB', 'TB']) {
    if (v < 1024 || u === 'TB') return u === 'B' ? `${v} B` : `${v < 10 ? v.toFixed(1) : Math.round(v)} ${u}`;
    v /= 1024;
  }
  return `${n} B`;
};
export const plural = (n: number, one: string, many = one + 's') => `${n.toLocaleString()} ${n === 1 ? one : many}`;

// The writes in flight: the header says "Saving…" until they land, then "Saved".
let inflight = 0;
const savedSubs = new Set<() => void>();
const bump = (d: number) => {
  inflight += d;
  savedSubs.forEach((f) => f());
};
export const useSaving = () =>
  useSyncExternalStore(
    (f) => (savedSubs.add(f), () => void savedSubs.delete(f)),
    () => inflight > 0,
  );

async function req<T>(method: string, url: string, body?: unknown): Promise<T> {
  const write = method !== 'GET';
  if (write) bump(1);
  try {
    const r = await fetch(url, { method, headers: body === undefined ? undefined : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(d.error || `HTTP ${r.status}`), { status: r.status });
    return d as T;
  } finally {
    if (write) bump(-1);
  }
}
export const getJ = <T>(url: string) => req<T>('GET', url);
export const postJ = <T>(url: string, body: unknown = {}) => req<T>('POST', url, body);
export const putJ = <T>(url: string, body: unknown = {}) => req<T>('PUT', url, body);

// A version every photos view refetches on: bumped by our own writes and by the server's events.
let version = 0;
const verSubs = new Set<() => void>();
export function invalidate() {
  version++;
  verSubs.forEach((f) => f());
}
anyEvents.add((name) => {
  if (name === 'photos' || name === 'questions' || name === 'organizations') invalidate();
});
export const useVersion = () =>
  useSyncExternalStore(
    (f) => (verSubs.add(f), () => void verSubs.delete(f)),
    () => version,
  );

/** GET a JSON resource and keep it fresh: refetches when `deps` change or something invalidates. */
export function useResource<T>(url: string | null, deps: unknown[] = [], pollMs = 0) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const v = useVersion();
  const seq = useRef(0);
  const load = useCallback(async () => {
    if (!url) return;
    const my = ++seq.current;
    try {
      const d = await getJ<T>(url);
      if (my === seq.current) {
        setData(d);
        setError(null);
      }
    } catch (e) {
      if (my === seq.current) setError(e instanceof Error ? e.message : String(e));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, ...deps]);
  useEffect(() => {
    void load();
  }, [load, v]);
  useEffect(() => {
    if (!pollMs) return;
    const t = setInterval(() => void load(), pollMs);
    return () => clearInterval(t);
  }, [load, pollMs]);
  return { data, error, reload: load, setData };
}

/** A workspace write with a toast on failure; refreshes the organization and every view on success. */
export async function act<T>(fn: () => Promise<T>, fail: string): Promise<T | null> {
  try {
    const r = await fn();
    invalidate();
    refreshSoon(100);
    return r;
  } catch (e) {
    toast(fail, { tone: 'warn', detail: e instanceof Error ? e.message : String(e) });
    return null;
  }
}

export function setOrg(o: Organization) {
  setV2((s) => ({ orgs: s.orgs.map((x) => (x.id === o.id ? o : x)) }));
}

// ------------------------------------------------------------------ dates in words

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export function datesLabel(a: string, b: string) {
  const s = new Date(a);
  const e = new Date(b);
  if (s.toDateString() === e.toDateString()) return `${s.toLocaleDateString('en-GB', { weekday: 'short' })} ${s.getDate()} ${MON[s.getMonth()]} ${s.getFullYear()}`;
  if (s.getFullYear() === e.getFullYear() && s.getMonth() === e.getMonth()) return `${s.getDate()}–${e.getDate()} ${MON[s.getMonth()]} ${s.getFullYear()}`;
  return `${s.getDate()} ${MON[s.getMonth()]} – ${e.getDate()} ${MON[e.getMonth()]} ${e.getFullYear()}`;
}
export function ago(ms: number) {
  const s = (Date.now() - ms) / 1000;
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return `${Math.round(s / 3600)} h ago`;
}
export const eta = (s?: number | null) =>
  s == null || !Number.isFinite(s) ? null : s < 90 ? `about ${Math.max(1, Math.round(s))} seconds` : s < 5400 ? `about ${Math.round(s / 60)} minutes` : `about ${Math.round(s / 3600)} hours`;

// ------------------------------------------------------------------ shared resources (one fetch for every view)

interface Entry<T> {
  data: T | null;
  error: string | null;
  ver: number;
  loading: Promise<void> | null;
  subs: Set<() => void>;
}
const shared = new Map<string, Entry<unknown>>();
function entry<T>(url: string): Entry<T> {
  let e = shared.get(url) as Entry<T> | undefined;
  if (!e) {
    e = { data: null, error: null, ver: -1, loading: null, subs: new Set() };
    shared.set(url, e as Entry<unknown>);
  }
  return e;
}
function fetchShared<T>(url: string) {
  const e = entry<T>(url);
  if (e.loading) return e.loading;
  const want = version;
  e.loading = getJ<T>(url)
    .then((d) => {
      e.data = d;
      e.error = null;
    })
    .catch((err) => {
      e.error = err instanceof Error ? err.message : String(err);
    })
    .finally(() => {
      e.ver = want;
      e.loading = null;
      e.subs.forEach((f) => f());
      if (version !== want && e.subs.size) void fetchShared(url);
    });
  return e.loading;
}
/** Read a shared JSON resource: every component using the same URL shares one request per change. */
export function useShared<T>(url: string | null, pollMs = 0): { data: T | null; error: string | null; reload: () => Promise<void> } {
  const v = useVersion();
  const [, force] = useState(0);
  useEffect(() => {
    if (!url) return;
    const e = entry<T>(url);
    const f = () => force((n) => n + 1);
    e.subs.add(f);
    if (e.ver !== version) void fetchShared<T>(url);
    return () => void e.subs.delete(f);
  }, [url, v]);
  useEffect(() => {
    if (!url || !pollMs) return;
    const t = setInterval(() => void fetchShared<T>(url), pollMs);
    return () => clearInterval(t);
  }, [url, pollMs]);
  const e = url ? entry<T>(url) : null;
  return { data: (e?.data as T) ?? null, error: e?.error ?? null, reload: () => (url ? fetchShared<T>(url) : Promise.resolve()) };
}
/** Put fresh data into a shared resource (a write returned the new proposal). */
export function primeShared<T>(url: string, data: T) {
  const e = entry<T>(url);
  e.data = data;
  e.ver = version;
  e.subs.forEach((f) => f());
}
