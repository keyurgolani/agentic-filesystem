// Photos API (proxied by the web server to the photo worker).
import { ApiError, type Message, type ThreadSummary } from '../api';
import { signalSignedOut } from '../auth';

export type JobStatus = 'queued' | 'scanning' | 'analyzing' | 'paused' | 'cancelled' | 'done' | 'error';

export interface PCounts {
  files?: number;
  photos?: number;
  videos?: number;
  sidecars?: number;
  junk?: number;
  small?: number;
  done?: number;
  cached?: number;
  errors?: number;
  bytes_read?: number;
  skipped_dirs?: number;
  finished?: boolean;
  last_error?: string;
}

export interface PJob {
  id: number;
  folder: string;
  paths: string[];
  status: JobStatus;
  created_at: number;
  updated_at: number;
  started_at: number | null;
  finished_at: number | null;
  error: string | null;
  counts: PCounts;
  warning: string | null;
  rate?: number;
  phase?: string | null;
  note?: string | null;
  eta_s?: number | null;
}

export interface PCategory {
  key: string;
  name: string;
  description: string;
  color: string;
  builtin: boolean;
  hotkey: number | null;
  labels: number;
}

export interface PThumb {
  id: number;
  sha1: string;
  name: string;
  aspect: number;
}

export interface PFolder extends PCategory {
  count: number;
  bytes: number;
  samples: PThumb[];
}

export interface PHeadFolder {
  support: number;
  threshold: number | null;
  precision: number | null;
  coverage: number | null;
  predicted: number;
  note?: string;
}

export interface PHead {
  labels: number;
  min_labels: number;
  active: boolean;
  stale: boolean;
  trained_at: number | null;
  report: { folders: Record<string, PHeadFolder>; accuracy: number; n: number; lam: number; temperature: number } | null;
  thresholds: Record<string, number | null> | null;
  target_precision: number;
}

export interface PTotals {
  files: number;
  analysed: number;
  photos: number;
  more: number;
  unsure: number;
  folders: number;
  duplicates: number;
  duplicate_groups: number;
  free_bytes: number;
  stacks: number;
  stacked: number;
  videos: number;
  sidecars: number;
  junk: number;
  labelled: number;
}

export interface PBoard {
  job: PJob;
  totals: PTotals;
  folders: PFolder[];
  unsure: { count: number; bytes: number; samples: PThumb[] };
  duplicates: { count: number; bytes: number; samples: PThumb[] };
  head: PHead;
  top_tags: { tag: string; count: number }[];
}

export interface PPhoto extends PThumb {
  path: string;
  size: number;
  width: number;
  height: number;
  category: string;
  assigned: string;
  suggestion: string;
  confidence: number;
  margin: number;
  source: string;
  labelled: boolean;
  tags: string[];
  vlm: { tags: string[]; folder: string | null; folder_key?: string | null; model: string } | null;
  taken: string | null;
  taken_src: string;
  camera: string | null;
  faces: number;
  stack: number;
  stack_top: boolean;
  dup: 'keep' | 'extra' | null;
  alternatives: [string, number][];
  score?: number;
  gps?: boolean;
  has_exif?: boolean;
  whatsapp?: boolean;
  sharp?: number;
}

export interface PDupGroup {
  kind: 'exact' | 'near';
  bytes: number;
  keep: number;
  members: PPhoto[];
}

export interface PStack {
  top: number;
  members: PPhoto[];
}

export interface PPlanDest {
  name: string;
  dir: string;
  files: number;
  photos: number;
  bytes: number;
  samples: { src: string; dst: string }[];
  bundles: string[][];
}

export interface PPlanSummary {
  destinations: PPlanDest[];
  moves: number;
  photos: number;
  folders: number;
  duplicates: { files: number; bytes: number; to: string };
  warnings: string[];
  in_place: number;
  unsure_left: number;
  dups_left: number;
  renamed: number;
  bundles: number;
  bundled_files: number;
}

export interface PlanOptions {
  dest: 'inside' | 'other';
  dest_folder?: string | null;
  group_by_year: boolean;
  duplicates: 'folder' | 'recycle' | 'leave';
  unsure: 'leave' | 'folder';
}

export interface PPlan {
  id: string;
  folder: string;
  base: string;
  options: PlanOptions;
  summary: PPlanSummary;
  text: string;
  saved?: boolean;
}

export interface PPlanRow {
  id: string;
  created_at: number;
  thread_id: number | null;
  summary: PPlanSummary;
  applied_at: number | null;
}

export interface PRecent {
  seq: number;
  id: number;
  sha1: string;
  category: string;
  suggestion: string;
}

export interface PVision {
  state: 'running' | 'waiting' | 'stopping' | 'stopped' | 'done';
  done: number;
  total: number;
  note: string | null;
  errors: number;
}

export interface PSuggest {
  path: string;
  photos: number;
  bytes: number;
}

async function req<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* not JSON */
  }
  if (res.status === 401 && res.headers.get('x-afs-auth') === 'required') signalSignedOut();
  if (!res.ok) throw new ApiError(res.status, data?.error || `${res.status} ${res.statusText}`);
  return data as T;
}

const qs = (o: Record<string, string | number | undefined | null>) =>
  Object.entries(o)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
    .join('&');

const P = '/api/photos';

export const papi = {
  jobs: () => req<{ jobs: PJob[] }>('GET', `${P}/jobs`),
  createJob: (folder: string, selection?: string[]) => req<{ job: PJob }>('POST', `${P}/jobs`, { folder, selection }),
  job: (id: number) => req<{ job: PJob; vision: PVision | null }>('GET', `${P}/jobs/${id}`),
  control: (id: number, action: 'pause' | 'resume' | 'cancel') => req<{ job: PJob }>('POST', `${P}/jobs/${id}/${action}`, {}),
  forget: (id: number) => req('DELETE', `${P}/jobs/${id}`),
  progress: (id: number, since: number) =>
    req<{ job: PJob; recent: PRecent[]; seq: number; vision: PVision | null }>('GET', `${P}/jobs/${id}/progress?${qs({ since })}`),
  board: (id: number) => req<PBoard>('GET', `${P}/jobs/${id}/board`),
  alreadyIn: (id: number) => req<{ enabled: boolean; count: number; checked?: number; error?: string }>('GET', `${P}/jobs/${id}/already-in`),
  photos: (id: number, category: string | null, offset: number, limit: number, order = 'confidence') =>
    req<{ total: number; items: PPhoto[] }>('GET', `${P}/jobs/${id}/photos?${qs({ category, offset, limit, order })}`),
  search: (id: number, q: string, mode: 'auto' | 'tags' | 'meaning') =>
    req<{ q: string; mode: 'tags' | 'meaning'; items: PPhoto[]; total: number }>('GET', `${P}/jobs/${id}/search?${qs({ q, mode })}`),
  duplicates: (id: number) =>
    req<{ groups: PDupGroup[]; stacks: PStack[]; free_bytes: number; exact: number; near: number }>('GET', `${P}/jobs/${id}/duplicates`),
  keep: (id: number, photo: number) => req('POST', `${P}/jobs/${id}/duplicates/keep`, { id: photo }),
  restore: (id: number, ids: number[]) => req<{ restored: number }>('POST', `${P}/jobs/${id}/set-aside`, { ids }),
  assign: (id: number, ids: number[], category: string | null, source: 'review' | 'move' = 'review') =>
    req<{ labelled: number; head: PHead }>('POST', `${P}/jobs/${id}/assign`, { ids, category, source }),
  accept: (id: number, ids: number[]) => req<{ labelled: number; head: PHead }>('POST', `${P}/jobs/${id}/accept`, { ids }),
  vision: (id: number, stop = false) => req<{ vision: PVision }>('POST', `${P}/jobs/${id}/vision`, stop ? { stop: true } : {}),
  plan: (id: number, options: PlanOptions) => req<{ plan: PPlan }>('POST', `${P}/jobs/${id}/plan`, { options, commit: false }),
  send: (id: number, options: PlanOptions, note: string, threadId: number | null) =>
    req<{ thread: ThreadSummary; message: Message; plan: PPlan }>('POST', `${P}/jobs/${id}/send`, { options, note, threadId }),
  plans: (id: number) => req<{ plans: PPlanRow[] }>('GET', `${P}/jobs/${id}/plans`),
  categories: () => req<{ categories: PCategory[]; head: PHead }>('GET', `${P}/categories`),
  addCategory: (name: string, description: string) => req<{ key: string; categories: PCategory[] }>('POST', `${P}/categories`, { name, description }),
  editCategory: (key: string, patch: { name?: string; description?: string }) =>
    req<{ categories: PCategory[] }>('PATCH', `${P}/categories/${key}`, patch),
  deleteCategory: (key: string) => req<{ categories: PCategory[] }>('DELETE', `${P}/categories/${key}`),
  head: () => req<PHead>('GET', `${P}/head`),
  train: () => req<PHead>('POST', `${P}/head/train`, {}),
  suggest: () => req<{ folders: PSuggest[]; indexed: number | null }>('GET', `${P}/suggest`),
};

export const thumbSrc = (sha1: string) => `${P}/thumb/${sha1}`;
export const previewSrc = (id: number) => `${P}/preview/${id}`;
