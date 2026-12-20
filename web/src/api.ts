import { signalSignedOut } from './auth';
export type Kind = 'folder' | 'video' | 'audio' | 'image' | 'subtitle' | 'doc' | 'archive' | 'code' | 'other';

export interface Entry {
  name: string;
  path: string;
  type: 'dir' | 'file' | 'other';
  size: number;
  mtime: number | null;
  kind: Kind;
  ext: string;
  totalSize?: number | null;
  fileCount?: number | null;
  isLink?: boolean;
  parent?: string;
}

export type AnnKind = 'summary' | 'info' | 'stats' | 'warning' | 'suggestion' | 'question' | 'note';

export interface Annotation {
  id: number;
  path: string;
  kind: AnnKind;
  key: string;
  title: string;
  body?: string;
  author: string;
  thread_id: number | null;
  created_at?: number;
  updated_at: number;
  item_size: number | null;
  item_mtime: number | null;
  pinned: boolean;
  dismissed?: boolean;
  stale?: boolean;
}

export interface Listing {
  path: string;
  name: string;
  parent: string | null;
  entries: Entry[];
  hiddenCount: number;
  indexed: boolean;
  annotations?: Annotation[];
}

export interface Root {
  name: string;
  path: string;
  total: number | null;
  used: number | null;
  free: number | null;
  available: boolean;
  totalSize: number | null;
  fileCount: number | null;
  kind?: 'share' | 'home' | 'volume';
  writable?: boolean;
}

export interface TrashPlace {
  path: string;
  kind: 'recycle' | 'xdg';
  for: string;
  exists: boolean;
}

export type Status = 'queued' | 'seen' | 'working' | 'needs_input' | 'done' | 'failed' | 'undone';

export type Action =
  | { type: 'chat' }
  | { type: 'move' | 'copy'; sources: string[]; dest: string }
  | { type: 'rename'; source: string; newName: string }
  | { type: 'mkdir'; parent: string; name: string }
  | { type: 'trash'; sources: string[] }
  | { type: 'organize'; folder: string }
  | { type: 'apply_plan'; plan: string; organizer: 'photos' | 'files' | 'claude'; folder: string; counts: Record<string, number> }
  | { type: 'summarize'; mode: 'selected' | 'files' | 'folders'; paths: string[]; recursive: boolean }
  | { type: 'answer'; question: number; value: unknown; state: 'answered' | 'skipped' | 'unsure'; similar: boolean; about: string[] }
  // On Claude's and the system's messages only: a plan to approve, a download question.
  | { type: 'proposal'; plan: string; sha256: string; counts: Record<string, number>; title: string | null }
  | { type: 'consent_request'; install: number; entry: string }
  | { type: 'integration_key'; integration: string; kind: string }
  | { type: 'action_proposal'; plan: string; sha256: string }
  // The applier's status line for a plan (system messages): its state, and Undo once it is applied.
  | { type: 'plan_status'; plan: string }
  // A task of an organization's agent work queue, offered in its conversation (Claude-first wave 2).
  | { type: 'agent_task'; task: string; organization: string; kind: string; level?: string }
  // Chat follows the consent levels (wave 4, DECISIONS 9): Claude's consent card, and the owner's answer to it.
  | { type: 'content_consent'; request: string; items: number; what: ('text' | 'image')[] }
  | { type: 'consent'; request: string; choice: 'once' | 'folder' | 'deny'; items: number; what: ('text' | 'image')[]; folder?: string };

/** One step of an agent's work (schemas/agent-step.v1.json; the event agent.step). */
export interface AgentStep {
  thread?: number | null;
  task?: string;
  org?: string;
  n: number;
  kind: 'look' | 'read' | 'tool' | 'write' | 'think' | 'wait' | 'done' | 'failed';
  title: string;
  tool?: string;
  model?: { provider: string; model: string; tier?: 'easy' | 'normal' | 'hard' };
  at: number;
}
export interface SpendAmount {
  usd?: number;
  tokens_in?: number;
  tokens_out?: number;
  cache_read?: number;
  images?: number;
  runs?: number;
  low?: number;
  high?: number;
}
/** schemas/spend.v1.json: spend so far, the estimate and an optional limit (null unless the owner sets one). */
export interface SpendV1 {
  scope: { kind: 'thread' | 'organization' | 'task' | 'run' | 'day'; id: string };
  spent: SpendAmount;
  estimate: SpendAmount | null;
  by_tier?: Partial<Record<'easy' | 'normal' | 'hard', SpendAmount>>;
  limit: number | null;
  api_equivalent?: boolean;
  at?: number;
}

export interface Message {
  id: number;
  thread_id: number;
  role: 'user' | 'claude' | 'system';
  text: string;
  selection: string[];
  action: Action | null;
  created_at: number;
  delivered_at: number | null;
}

export interface ThreadSummary {
  id: number;
  title: string;
  status: Status;
  created_at: number;
  updated_at: number;
  unread_for_user: boolean;
  message_count: number;
  last_message: { id: number; role: Message['role']; text: string; created_at: number } | null;
  last_action: string | null;
}

export interface PendingPath {
  path: string;
  thread_id: number;
  type: string;
}

export interface IndexStatus {
  state: 'starting' | 'idle' | 'crawling' | 'totals';
  fts?: boolean;
  items: number;
  lastFullAt: number | null;
  startedAt?: number | null;
  scanned: number;
  dirs?: number;
  queued?: number;
  errors?: number;
  current?: string | null;
  jobs: string[];
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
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

export const api = {
  roots: () => req<{ roots: Root[]; trash?: TrashPlace[]; warnPrefixes?: string[] }>('GET', '/api/roots'),
  list: (path: string, hidden = false) => req<Listing>('GET', `/api/list?${qs({ path, hidden: hidden ? 1 : undefined })}`),
  search: (q: string, under?: string, kind?: string, limit = 200) =>
    req<{ results: Entry[]; ms: number; index: IndexStatus }>('GET', `/api/search?${qs({ q, under, kind, limit })}`),
  indexStatus: () => req<IndexStatus>('GET', '/api/index/status'),
  indexEntry: (path: string) =>
    req<{ path: string; indexed: boolean; entry: Entry | null; lastFullAt: number | null }>('GET', `/api/index/entry?${qs({ path })}`),
  threads: () => req<{ threads: ThreadSummary[]; pending: PendingPath[]; agentOnline: boolean; applierOnline?: boolean; applierMode?: 'auto' | 'agent'; installRunner?: boolean }>('GET', '/api/threads'),
  thread: (id: number) => req<{ thread: ThreadSummary; messages: Message[] }>('GET', `/api/threads/${id}`),
  createThread: (text: string, selection: string[], action: Action) =>
    req<{ thread: ThreadSummary; message: Message; plan?: string }>('POST', '/api/threads', { text, selection, action }),
  addMessage: (id: number, text: string, selection: string[], action: Action) =>
    req<{ thread: ThreadSummary; message: Message; plan?: string }>('POST', `/api/threads/${id}/messages`, { text, selection, action }),
  markRead: (id: number) => req('POST', `/api/threads/${id}/read`, {}),
  deleteThread: (id: number) => req('DELETE', `/api/threads/${id}`),
  annotation: (id: number) => req<{ annotation: Annotation }>('GET', `/api/annotations/${id}`),
  annotationFlag: (id: number, which: 'pin' | 'dismiss', value: boolean) =>
    req<{ annotation: Annotation }>('POST', `/api/annotations/${id}/${which}`, { value }),
};

export const fileUrl = (path: string) => `/api/file?${qs({ path })}`;
export const thumbUrl = (path: string, mtime?: number | null, size = 256) =>
  `/api/thumb?${qs({ path, size: size === 256 ? undefined : size, m: mtime ?? undefined })}`;
