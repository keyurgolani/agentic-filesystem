// Shared pieces of Browse in the new design (Lagoon 2, COMPONENTS §3-6): row heights per density, kind groups,
// Claude's inline note, folder peeks and the hover actions.
import { useEffect, useState, useSyncExternalStore } from 'react';
import type React from 'react';
import { api, thumbUrl, type Annotation, type Entry } from '../api';
import { bandOf, ClaudeMark, extLabel, Icon } from '../icons';
import { askClaude, getState, set } from '../store';
import { lsGet, lsSet, parentOf } from '../util';
import { useDensity } from '../shellpref';

export const THUMB_EXT = new Set('jpg jpeg png gif webp avif tif tiff heic heif jxl svg'.split(' '));
export const isPhoto = (e: Pick<Entry, 'kind' | 'ext'>) => e.kind === 'image' && THUMB_EXT.has((e.ext || '').toLowerCase());

const mqPhone = typeof window !== 'undefined' ? window.matchMedia('(max-width: 760px)') : null;
const phoneSub = (f: () => void) => {
  mqPhone?.addEventListener('change', f);
  return () => mqPhone?.removeEventListener('change', f);
};
export const usePhone = () => useSyncExternalStore(phoneSub, () => !!mqPhone?.matches);

/** The list's row height: 34 px comfortable, 28 compact, 56 on a phone (a name and a meta line). */
export function useRowHeight() {
  const density = useDensity();
  const phone = usePhone();
  return phone ? 56 : density === 'compact' ? 28 : 34;
}

// ------------------------------------------------------------------ kind groups ("Folders 10", "Documents 63")

const DOC_EXT = new Set('pdf doc docx odt rtf pages txt md markdown epub xls xlsx csv ods numbers tsv ppt pptx odp key'.split(' '));
export type Group = 'folders' | 'documents' | 'photos' | 'videos' | 'music' | 'code' | 'archives' | 'other';
export const GROUP_LABEL: Record<Group, string> = {
  folders: 'Folders',
  documents: 'Documents',
  photos: 'Photos',
  videos: 'Videos',
  music: 'Music',
  code: 'Code',
  archives: 'Archives',
  other: 'Other',
};
export const GROUP_ORDER: Group[] = ['folders', 'documents', 'photos', 'videos', 'music', 'code', 'archives', 'other'];
export function groupOf(e: Entry): Group {
  if (e.type === 'dir') return 'folders';
  const ext = (e.ext || '').toLowerCase();
  if (e.kind === 'image') return 'photos';
  if (e.kind === 'video') return 'videos';
  if (e.kind === 'audio') return 'music';
  if (e.kind === 'code') return 'code';
  if (e.kind === 'archive') return 'archives';
  if (e.kind === 'doc' || DOC_EXT.has(ext)) return 'documents';
  if (e.kind === 'subtitle') return 'videos';
  return 'other';
}
/** The filter chips of the grid (All · Folders · Documents · Photos · Archives). */
export const FILTERS: { key: 'all' | Group; label: string; icon?: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'folders', label: 'Folders', icon: 'folder' },
  { key: 'documents', label: 'Documents', icon: 'doc' },
  { key: 'photos', label: 'Photos', icon: 'image' },
  { key: 'archives', label: 'Archives', icon: 'archive' },
];

// ------------------------------------------------------------------ Claude's (or your) note, inline after the name

/** Claude's one-line note (clay with the spark) or yours (a comment icon): truncates first; a click opens the card. */
export function NoteInline({ list }: { list: Annotation[] }) {
  const a = list[0];
  const claude = a.author === 'claude' || a.author.startsWith('local-model:');
  return (
    <button
      type="button"
      className={'ft-note' + (claude ? ' clay' : '') + (a.stale ? ' stale' : '')}
      title={`${claude ? (a.author === 'claude' ? 'Claude' : 'A local model') : 'Your note'}: ${a.title}${a.stale ? ' (may be out of date)' : ''}`}
      onMouseDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
        set({ annCard: { id: a.id, x: r.left, y: r.bottom + 6 } });
      }}
      tabIndex={-1}
    >
      {claude ? <ClaudeMark size={13} /> : <Icon name="comment" size={13} />}
      <span>{a.title}</span>
      {list.length > 1 && <span className="more">+{list.length - 1}</span>}
    </button>
  );
}

// ------------------------------------------------------------------ hover actions (Quick Look, Ask Claude, ⋯)

export function RowActions({ e }: { e: Entry }) {
  const stop = (ev: React.MouseEvent) => ev.stopPropagation();
  const menuAt = (ev: React.MouseEvent) => {
    ev.stopPropagation();
    if (!getState().selection.has(e.path)) set({ selection: new Set([e.path]), anchor: e.path, focus: e.path });
    const r = (ev.currentTarget as HTMLElement).getBoundingClientRect();
    set({ menu: { x: r.left - 200, y: r.bottom + 4, paths: [...getState().selection], folder: e.type === 'dir' ? e.path : parentOf(e.path), background: false } });
  };
  return (
    <span className="ft-acts" onMouseDown={stop} onDoubleClick={stop}>
      <button type="button" tabIndex={-1} aria-label={`Quick Look ${e.name}`} title="Quick Look (Space)" onClick={(ev) => (ev.stopPropagation(), set({ quickLook: e.path }))}>
        <Icon name="eye" size={16} />
      </button>
      <button type="button" tabIndex={-1} className="clay" aria-label={`Ask Claude about ${e.name}`} title="Ask Claude" onClick={(ev) => (ev.stopPropagation(), askClaude([e.path]))}>
        <ClaudeMark size={15} />
      </button>
      <button type="button" tabIndex={-1} aria-label={`More for ${e.name}`} title="More" onClick={menuAt}>
        <Icon name="more" size={16} />
      </button>
    </span>
  );
}

// ------------------------------------------------------------------ folder peeks (the first photos inside a folder)

const peeks = new Map<string, { thumbs: string[]; count: number } | 'loading' | 'failed'>();
const peekSubs = new Set<() => void>();
let running = 0;
const queue: string[] = [];
function pump() {
  while (running < 3 && queue.length) {
    const p = queue.shift()!;
    running++;
    api
      .list(p)
      .then((l) => {
        const files = l.entries.filter((x) => x.type === 'file');
        const thumbs = files.filter(isPhoto).slice(0, 3).map((x) => thumbUrl(x.path, x.mtime, 128));
        peeks.set(p, { thumbs, count: l.entries.length });
      })
      .catch(() => peeks.set(p, 'failed'))
      .finally(() => {
        running--;
        peekSubs.forEach((f) => f());
        pump();
      });
  }
}
/** What a folder holds, for its tile: up to three photo thumbnails and the item count (read once, a few at a time). */
export function useFolderPeek(path: string, on = true) {
  const [, setN] = useState(0);
  useEffect(() => {
    if (!on) return;
    const f = () => setN((n) => n + 1);
    peekSubs.add(f);
    if (!peeks.has(path)) {
      peeks.set(path, 'loading');
      queue.push(path);
      pump();
    }
    return () => void peekSubs.delete(f);
  }, [path, on]);
  const v = peeks.get(path);
  return typeof v === 'object' ? v : null;
}
/** Forget peeks under a folder after it changes (a move into it). */
export const forgetPeek = (path: string) => peeks.delete(path);

// ------------------------------------------------------------------ the grid's icon size (the status bar's slider)
const SIZE_KEY = 'afs.v2.tile';
let tileSize = lsGet<number>(SIZE_KEY, 148);
const sizeSubs = new Set<() => void>();
export function setTileSize(n: number) {
  tileSize = Math.max(112, Math.min(240, Math.round(n)));
  lsSet(SIZE_KEY, tileSize);
  sizeSubs.forEach((f) => f());
}
export const useTileSize = () =>
  useSyncExternalStore(
    (f) => {
      sizeSubs.add(f);
      return () => sizeSubs.delete(f);
    },
    () => tileSize,
  );

// ------------------------------------------------------------------ big folders and document pages (grid, inspector, preview)

const BAND_COLOR = (b: string) => `var(--kind-${b})`;

/** A big folder that shows what's inside: up to three photos on its back panel, the count on its front. */
export function FolderPeek({ path, w, special, count }: { path: string; w: number; special?: 'recycle' | 'share' | null; count?: number }) {
  const peek = useFolderPeek(path, !special);
  const n = peek?.count ?? count;
  return (
    <span className="folder-big" style={{ width: w, height: Math.round(w * 0.79) }} aria-hidden="true">
      <span className="back" />
      {!!peek?.thumbs.length && (
        <span className="peek">
          {peek.thumbs.map((t) => (
            <img key={t} src={t} alt="" loading="lazy" draggable={false} />
          ))}
        </span>
      )}
      <span className="front">{n != null && <span className="ct ui-num">{n.toLocaleString()}</span>}</span>
    </span>
  );
}

/** Documents whose first page the server draws (PDF, Word and other office files; never protected or sensitive ones). */
export const PAGE_EXT = new Set('pdf docx doc odt rtf pptx odp xlsx ods txt md'.split(' '));
// Pages the server refused (a sensitive file, no text to draw): the badge stays, and it isn't asked again this session.
const noPage = new Set<string>();

/** A document's first page (from the server, cached by content), with its type's badge; the drawn stand-in page while
 * it loads and whenever there is none (protected or sensitive files never get one). */
export function PageThumb({ e, h }: { e: Entry; h: number }) {
  const band = bandOf(e.kind, e.ext);
  const key = `${e.path}|${e.mtime ?? ''}`;
  const can = PAGE_EXT.has((e.ext || '').toLowerCase()) && !noPage.has(key);
  const [ok, setOk] = useState<'wait' | 'yes' | 'no'>(can ? 'wait' : 'no');
  useEffect(() => setOk(can ? 'wait' : 'no'), [key, can]);
  return (
    <span className={'page-thumb' + (ok === 'yes' ? ' real' : '')} style={{ height: h }} aria-hidden="true">
      {ok !== 'no' && (
        <img
          src={thumbUrl(e.path, e.mtime, h > 200 ? 1600 : 256)}
          alt=""
          loading="lazy"
          onLoad={() => setOk('yes')}
          onError={() => {
            noPage.add(key);
            setOk('no');
          }}
        />
      )}
      {ok !== 'yes' && <span className="fold" />}
      {/* The type badge: the kind colour darkened so white text has 4.5:1 in both themes. */}
      <span className="ext" style={{ background: `color-mix(in srgb, ${BAND_COLOR(band)} 66%, black)` }}>
        {extLabel(e.ext) || 'FILE'}
      </span>
    </span>
  );
}

