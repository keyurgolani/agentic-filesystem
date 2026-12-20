// The files lens's data (redesign wave 3): the worker's Understanding of each part of the folder (WP-F1) and its one
// proposal (WP-F2), read through the organization's run (/api/organize/runs/:run/...), written through the
// organization (/api/v1/organizations/:id/edit | understanding | comments | revise | restore) so every edit is recorded,
// the current revision's tree follows, and every view refetches.
import type { Organization } from '../../shell/v2store';
import { act, postJ, primeShared, setOrg } from './api';

export interface URow {
  path: string;
  name: string;
  dir: boolean;
  kind: string;
  kind_label: string;
  detected?: string;
  treatment: string;
  treatment_label: string;
  why: string;
  confidence: number;
  source: 'markers' | 'rules' | 'model' | 'you';
  bytes: number;
  files: number;
  facts: Record<string, unknown> & { overlap?: { with: string; pct: number } };
  caches?: { path: string; bytes: number; files: number }[];
  answered?: number;
  rule?: number;
}
export interface Understanding {
  folder: string;
  rows: URow[];
  mix: { key: string; label: string; pct: number }[];
  how: { markers: number; sampled: number; not_opened: number; model: string | null };
  caches: { bytes: number; count: number };
  llm: { model: string | null; asked: number; waiting: string | null };
  owned_here: string[];
  seconds: number;
}
export interface FNode {
  id: string;
  name: string;
  kind: 'folder' | 'file' | 'unit' | 'recycle' | 'recycled' | 'more';
  count: number;
  bytes?: number;
  tag?: 'new' | 'moved' | 'renamed' | 'kept' | 'asis' | 'photos' | 'unwrapped';
  was?: string;
  /** Where a moved or renamed item is on disk now (relative to the folder). */
  src?: string;
  why?: string;
  out?: 'moved' | 'renamed' | 'recycle';
  unit?: string;
  folded?: boolean;
  change?: string;
  children?: FNode[];
}
export interface ChangeItem {
  id: string;
  type: string;
  title: string;
  why: string;
  on: boolean;
  by?: string | null;
  count: number;
  bytes: number;
  ops: { op: string; src: string; dst: string | null; why?: string | null }[];
  files?: { path: string; name: string; mtime: number; size: number }[];
  keeper?: string;
  original?: string;
  unsure?: boolean;
  bytes_total?: number;
}
export interface ChangeGroup {
  key: string;
  title: string;
  icon: string;
  count: number;
  ops: number;
  bytes: number;
  summary: string;
  items: ChangeItem[];
}
export interface FTotals {
  changes: number;
  moves: number;
  renames: number;
  new_folders: number;
  recycle: number;
  recycle_bytes: number;
  top_before: number;
  top_after: number;
  loose_before: number;
  loose_after: number;
  dupes_before: number;
  dupes_after: number;
}
export interface FProposal {
  run: number;
  folder: string;
  version: string;
  tree: FNode;
  before: FNode;
  groups: ChangeGroup[];
  totals: FTotals;
  understanding: { rows: URow[] };
  decisions: Record<string, unknown>;
  whole: { count: number; parts: { path: string; name: string; kind_label: string; treatment: string; treatment_label: string }[] };
  photos: { path: string; name: string; files: number; why: string }[];
  caches: { on: boolean; bytes: number; count: number };
  syncthing: string[];
  ms: number;
}

export const runOf = (o: Organization) => o.sections.find((s) => s.lens === 'files' && s.source?.kind === 'files_run')?.source?.id ?? null;
export const folderOf = (o: Organization) => o.sections.find((s) => s.lens === 'files')?.folder ?? o.scope.folders[0];
export const propUrl = (run: number | null) => (run ? `/api/organize/runs/${run}/proposal` : null);

/** A direct edit of the proposal (instant, no Claude): one decision, or edits. The new proposal primes every view. */
export async function editProposal(org: Organization, body: { key?: string; value?: unknown; edits?: unknown[] }, fail = 'Couldn’t change the proposal') {
  const r = await act(() => postJ<{ organization: Organization; proposal: FProposal }>(`/api/v1/organizations/${org.id}/edit`, body), fail);
  if (r) {
    setOrg(r.organization);
    const run = runOf(r.organization);
    if (run) primeShared(propUrl(run)!, { proposal: r.proposal });
  }
  return r;
}

/** Correct how Understand treats a part (a rule for that path), or forget the correction. */
export async function correctPart(org: Organization, path: string, body: { treatment?: string; forget?: boolean }) {
  return act(() => postJ<{ organization: Organization }>(`/api/v1/organizations/${org.id}/understanding`, { path, ...body }), 'Couldn’t change how I treat it');
}

export const TREAT_ICON: Record<string, string> = {
  whole: 'box', photos: 'image', tidy: 'broom', ask: 'question', keep: 'lock', unwrap: 'up', recycle: 'recycle', sort: 'folders', protected: 'shield',
};
export const KIND_ICON: Record<string, [string, string]> = {
  code: ['code', 'var(--k-code)'], git: ['git', 'var(--k-code)'], documents: ['doc', 'var(--k-doc)'], photos: ['image', 'var(--k-image)'],
  music: ['music', 'var(--k-audio)'], media: ['film', 'var(--k-video)'], videos: ['film', 'var(--k-video)'], backup: ['archive', 'var(--k-archive)'],
  repository: ['shield', 'var(--k-other)'], library: ['book', 'var(--k-sheet)'], owned: ['shield', 'var(--k-other)'], extracted: ['archive', 'var(--k-archive)'],
  wrapper: ['folder', 'var(--k-folder)'], installers: ['box', 'var(--k-archive)'], mixed: ['folders', 'var(--k-folder)'], loose: ['file', 'var(--k-other)'],
  empty: ['folder', 'var(--k-other)'],
};
export const MIX_COLOR: Record<string, string> = {
  photos: 'var(--k-image)', installers: 'var(--k-archive)', code: 'var(--k-code)', documents: 'var(--k-doc)', music: 'var(--k-audio)', videos: 'var(--k-video)',
  other: 'var(--k-other)',
};
export const TAG_WORD: Record<string, string> = {
  new: 'NEW', moved: 'MOVED', renamed: 'RENAMED', kept: 'KEPT WHOLE', asis: 'KEPT AS-IS', photos: 'AS PHOTOS', unwrapped: 'UNWRAPPED',
};
/** What a correction may set a part to, in plain words (the label menu on Understand). */
export const CHOICES: { value: string; label: string; hint: string }[] = [
  { value: 'whole', label: 'Keep it whole', hint: 'nothing inside is suggested; it moves only as one' },
  { value: 'tidy', label: 'Tidy it', hint: 'duplicates, versions, junk and empty folders inside' },
  { value: 'photos', label: 'Organize it as photos', hint: 'trips and occasions, in the Photos workspace' },
  { value: 'keep', label: 'A copy I keep as-is', hint: 'only exact copies and junk are cleaned' },
];

/** Differences between two revisions' trees, by node id: added, changed (count, tag or name) and removed. */
export function diffTrees(prev: FNode | null | undefined, cur: FNode | null | undefined) {
  const map = (t: FNode | null | undefined) => {
    const m = new Map<string, FNode>();
    const walk = (n: FNode) => {
      if (n.kind !== 'more') m.set(n.id, n);
      (n.children ?? []).forEach(walk);
    };
    if (t) walk(t);
    return m;
  };
  const a = map(prev);
  const b = map(cur);
  const added = new Set<string>();
  const changed = new Set<string>();
  const removed: FNode[] = [];
  if (!prev) return { added, changed, removed };
  // A node the earlier tree never listed (its folder was folded, or past the files shown) is unknown, not added.
  const listed = (id: string) => {
    const i = id.lastIndexOf('/');
    const parent = i < 0 ? '#root' : id.slice(0, i);
    const p = a.get(parent);
    return !!p && !p.folded && !(p.children ?? []).some((c) => c.kind === 'more');
  };
  for (const [id, n] of b) {
    const o = a.get(id);
    if (!o) {
      if (listed(id)) added.add(id);
    } else if (o.count !== n.count || (o.tag ?? '') !== (n.tag ?? '') || o.name !== n.name) changed.add(id);
  }
  const shown = (id: string) => {
    const i = id.lastIndexOf('/');
    const parent = i < 0 ? '#root' : id.slice(0, i);
    const p = b.get(parent);
    return !!p && !p.folded && !(p.children ?? []).some((c) => c.kind === 'more');
  };
  for (const [id, n] of a) if (!b.has(id) && n.id !== '#root' && (shown(id) || !b.has(id.slice(0, Math.max(0, id.lastIndexOf('/'))) || '#root'))) removed.push(n);
  // Only the highest removed node of a removed branch is listed.
  const ids = new Set(removed.map((n) => n.id));
  const top = removed.filter((n) => {
    const parts = n.id.split('/');
    for (let i = parts.length - 1; i > 0; i--) if (ids.has(parts.slice(0, i).join('/'))) return false;
    return true;
  });
  return { added, changed, removed: top };
}
