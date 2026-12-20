import type { Entry, Kind } from './api';


export function fmtBytes(n: number | null | undefined): string {
  if (n == null || Number.isNaN(n)) return '—';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

export function fmtCount(n: number | null | undefined): string {
  if (n == null) return '—';
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${n < 10_000 ? (n / 1000).toFixed(1) : Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(n < 10_000_000 ? 1 : 0)}M`;
}

const dtTime = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const dtMonthDay = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const dtFull = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
const dtLong = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export function fmtDate(ms: number | null | undefined): string {
  if (!ms) return '—';
  const d = new Date(ms);
  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (ms >= startToday) return `Today ${dtTime.format(d)}`;
  if (ms >= startToday - 86_400_000) return `Yesterday ${dtTime.format(d)}`;
  if (d.getFullYear() === now.getFullYear()) return `${dtMonthDay.format(d)}, ${dtTime.format(d)}`;
  return dtFull.format(d);
}

export const fmtLong = (ms: number | null | undefined) => (ms ? dtLong.format(new Date(ms)) : '—');
export const fmtTime = (ms: number) => dtTime.format(new Date(ms));

export function timeAgo(ms: number): string {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 45) return 'now';
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  if (s < 86400 * 7) return `${Math.round(s / 86400)}d`;
  return dtMonthDay.format(new Date(ms));
}

export const baseName = (p: string) => p.slice(p.lastIndexOf('/') + 1);
export const parentOf = (p: string) => p.slice(0, Math.max(p.lastIndexOf('/'), 0)) || '/';
// The browsable roots (volumes) come from the server (/api/roots).
let ROOTS: string[] = [];
export function setRoots(paths: string[]) {
  ROOTS = [...paths].sort((a, b) => b.length - a.length);
}
export const rootPaths = () => ROOTS;
/** The root (share) a path is under. */
export const shareOf = (p: string) => ROOTS.find((r) => p === r || p.startsWith(r + '/')) ?? p.split('/').slice(0, 4).join('/');
export const isShare = (p: string) => ROOTS.includes(p);
export const isUnder = (p: string, dir: string) => p.startsWith(dir + '/');

/** "…/media/movies" for compact display. */
/** A title with absolute paths in it ("rename a to b in /srv/media/Downloads"), each path shortened the way shortPath
 * does (…/media/Downloads), for one-line lists (Home's recent changes, Activity). The full title stays in `title`. */
export function tidyPaths(text: string, keep = 2): string {
  return text.replace(/(^|\s)(\/[^\s“”"']+)/g, (_m, pre: string, p: string) => pre + shortPath(p, keep));
}

export function shortPath(p: string, keep = 2): string {
  // Relative to the folder that holds the path's root: /srv/nas/media/movies -> media/movies.
  const root = ROOTS.find((r) => p === r || p.startsWith(r + '/'));
  const cut = root ? root.slice(0, root.lastIndexOf('/') + 1) : '';
  const rel = cut && p.startsWith(cut) ? p.slice(cut.length) : p;
  const parts = rel.split('/');
  return parts.length <= keep ? rel : '…/' + parts.slice(-keep).join('/');
}

export const KIND_LABEL: Record<Kind, string> = {
  folder: 'Folder',
  video: 'Video',
  audio: 'Audio',
  image: 'Image',
  subtitle: 'Subtitles',
  doc: 'Document',
  archive: 'Archive',
  code: 'Code',
  other: 'File',
};

export function kindLabel(e: Pick<Entry, 'kind' | 'ext' | 'type'>): string {
  if (e.kind === 'folder') return 'Folder';
  const ext = e.ext ? e.ext.toUpperCase() : '';
  if (e.kind === 'other') return ext ? `${ext} file` : 'File';
  return ext ? `${ext} ${KIND_LABEL[e.kind].toLowerCase()}` : KIND_LABEL[e.kind];
}

export type SortKey = 'name' | 'size' | 'kind' | 'mtime';
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export function sortEntries(list: Entry[], key: SortKey, dir: 1 | -1): Entry[] {
  const sizeOf = (e: Entry) => (e.type === 'dir' ? (e.totalSize ?? -1) : e.size);
  const cmp = (a: Entry, b: Entry): number => {
    let r = 0;
    if (key === 'size') r = sizeOf(a) - sizeOf(b);
    else if (key === 'mtime') r = (a.mtime ?? 0) - (b.mtime ?? 0);
    else if (key === 'kind') r = collator.compare(kindLabel(a), kindLabel(b));
    if (r === 0) r = collator.compare(a.name, b.name);
    return r * dir;
  };
  const dirs = list.filter((e) => e.type === 'dir').sort(cmp);
  const files = list.filter((e) => e.type !== 'dir').sort(cmp);
  return dirs.concat(files);
}

export function copyText(text: string): boolean {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      void navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through */
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

export const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
export const modKey = isMac ? '⌘' : 'Ctrl';

export function lsGet<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v == null ? fallback : (JSON.parse(v) as T);
  } catch {
    return fallback;
  }
}
export function lsSet(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* private mode */
  }
}

/** "1 item", "3 items": every count in the new design goes through here (no "1 items"). */
export function plural(n: number, word: string, many?: string): string {
  return `${n.toLocaleString()} ${n === 1 ? word : (many ?? word + 's')}`;
}

let PLACES: { name: string; path: string }[] = [];
/** The places (roots) with their names, for place-relative paths; the store sets them when it loads the roots. */
export const setPlaces = (p: { name: string; path: string }[]) => {
  PLACES = [...p].sort((a, b) => b.path.length - a.path.length);
};
/** A place-relative path for people ("library › Downloads › Taxes"); never the host's absolute path. The full path goes
 * in a tooltip and Copy path. */
export function placePath(p: string, sep = ' › '): string {
  const r = PLACES.find((x) => p === x.path || (x.path !== '/' && p.startsWith(x.path + '/')));
  if (!r) return shortPath(p, 3).replace(/\//g, sep);
  const rest = p.slice(r.path.length).split('/').filter(Boolean);
  return [r.name, ...rest].join(sep);
}
