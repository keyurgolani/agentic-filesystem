// Annotations: notes Claude (or a local model) attaches to files and folders, shown on the row.
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type React from 'react';
import { api, type AnnKind, type Annotation } from '../api';
import { Icon } from '../icons';
import { ctxProps, openMenu, type MGroups } from '../menu';
import { getState, openThread, requestSummary, reveal, sendMessage, set, setAnnView, setFeature, shellHooks, toast, useStore } from '../store';
import { copyText, fmtLong, timeAgo, baseName } from '../util';
import { renderMarkdown } from './ClaudePanel';
import { openFilesOrganizer } from '../organize/fstore';

export const ANN_KIND: Record<AnnKind, { icon: string; label: string; color: string }> = {
  summary: { icon: 'lines', label: 'Summary', color: 'var(--ann-summary)' },
  info: { icon: 'info', label: 'Info', color: 'var(--ann-info)' },
  stats: { icon: 'bars', label: 'Stats', color: 'var(--ann-stats)' },
  warning: { icon: 'alert', label: 'Warning', color: 'var(--ann-warning)' },
  suggestion: { icon: 'sparkle', label: 'Suggestion', color: 'var(--ann-suggestion)' },
  question: { icon: 'question', label: 'Question', color: 'var(--ann-question)' },
  note: { icon: 'comment', label: 'Your note', color: 'var(--ann-info)' },
};

const indexCache = new WeakMap<object, Map<string, Annotation[]>>();
/** Annotations by path from every loaded listing (a folder's own and its children's). */
export function annIndexFor(listings: ReturnType<typeof getState>['listings']): Map<string, Annotation[]> {
  let m = indexCache.get(listings);
  if (m) return m;
  m = new Map();
  for (const l of Object.values(listings)) {
    for (const a of l.data?.annotations ?? []) {
      const arr = m.get(a.path) ?? [];
      if (!arr.some((x) => x.id === a.id)) arr.push(a);
      m.set(a.path, arr);
    }
  }
  indexCache.set(listings, m);
  return m;
}
export function useAnnotationIndex(): Map<string, Annotation[]> {
  return useStore((s) => annIndexFor(s.listings));
}
/** A path's annotations when they are shown, for tiles and column cells. */
export function AnnFor({ path, compact }: { path: string; compact?: boolean }) {
  const list = useStore((s) => (s.annShow ? annIndexFor(s.listings).get(path) : undefined));
  return list?.length ? <AnnChip list={list} compact={compact} /> : null;
}

const authorLabel = (a: string) => (a === 'claude' ? 'Claude' : a.startsWith('local-model:') ? a.slice(12) + ' (local)' : a);

export function annMenu(a: Annotation, at?: { x: number; y: number }): MGroups {
  return [
    [
      a.kind === 'suggestion' && a.key === 'files-organizer' ? { label: 'Open the Files organizer', icon: 'folders', run: () => (shellHooks.organize ? shellHooks.organize([a.path], 'files') : void openFilesOrganizer(a.path)) } : null,
      { label: 'Open card', icon: 'eye', run: () => set({ annCard: { id: a.id, x: at?.x ?? 200, y: at?.y ?? 200 } }) },
      a.thread_id ? { label: 'Open conversation', icon: 'chat', run: () => openThread(a.thread_id!) } : null,
      { label: 'Copy text', icon: 'clipboard', run: () => void copyAnnotation(a) },
    ],
    [
      { label: a.pinned ? 'Unpin' : 'Pin', icon: 'pin', run: () => void flag(a, 'pin', !a.pinned) },
      { label: 'Dismiss', icon: 'x', run: () => void flag(a, 'dismiss', true) },
      { label: 'Re-run (ask Claude again)', icon: 'refresh', run: () => void rerun(a) },
    ],
  ];
}

async function copyAnnotation(a: Annotation) {
  let body = a.body;
  if (body == null) body = (await api.annotation(a.id).catch(() => null))?.annotation.body ?? '';
  toast(copyText(`${a.title}\n\n${body}`.trim()) ? 'Copied' : 'Could not copy', { tone: 'ok', ms: 1800 });
}

async function flag(a: Annotation, which: 'pin' | 'dismiss', value: boolean) {
  try {
    await api.annotationFlag(a.id, which, value);
    if (which === 'dismiss') toast('Annotation dismissed', { tone: 'ok', ms: 2200 });
  } catch {
    toast('Could not update the annotation', { tone: 'warn' });
  }
}

async function rerun(a: Annotation) {
  const what = ANN_KIND[a.kind]?.label.toLowerCase() ?? 'note';
  await sendMessage(`Please redo this ${what} for ${baseName(a.path)} (annotation ${a.id}, kind ${a.kind}${a.key ? `, key ${a.key}` : ''}): “${a.title}”.`, { type: 'chat' }, { mode: 'new', selection: [a.path] });
}

/** The chip on a row: kind icon plus the one-line title. */
export const AnnChip = memo(function AnnChip({ list, compact }: { list: Annotation[]; compact?: boolean }) {
  const a = list[0];
  const k = ANN_KIND[a.kind] ?? ANN_KIND.info;
  return (
    <button
      className={'ann-chip k-' + a.kind + (a.stale ? ' stale' : '') + (compact ? ' compact' : '') + (a.pinned ? ' pinned' : '')}
      style={{ '--ak': k.color } as React.CSSProperties}
      title={`${k.label} · ${a.title}${a.stale ? ' (may be out of date)' : ''}`}
      onMouseDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        if (a.kind === 'suggestion' && a.key === 'files-organizer') return void (shellHooks.organize ? shellHooks.organize([a.path], 'files') : openFilesOrganizer(a.path));
        const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
        set({ annCard: { id: a.id, x: r.left, y: r.bottom + 6 } });
      }}
      {...ctxProps(() => annMenu(a, { x: 240, y: 200 }), `${k.label}: ${a.title}`)}
    >
      <Icon name={k.icon} size={11} />
      {!compact && <span className="ann-title">{a.title}</span>}
      {list.length > 1 && <span className="ann-more">+{list.length - 1}</span>}
    </button>
  );
});

/** The slim banner when the open folder itself is annotated. */
export function AnnBanner() {
  const cwd = useStore((s) => s.cwd);
  const show = useStore((s) => s.annShow);
  const all = useStore((s) => s.listings[s.cwd]?.data?.annotations);
  const anns = useMemo(() => all?.filter((a) => a.path === cwd), [all, cwd]);
  if (!show || !anns?.length) return null;
  return (
    <div className="ann-banners">
      {anns.slice(0, 2).map((a) => {
        const k = ANN_KIND[a.kind] ?? ANN_KIND.info;
        return (
          <button
            key={a.id}
            className={'ann-banner' + (a.stale ? ' stale' : '')}
            style={{ '--ak': k.color } as React.CSSProperties}
            onClick={(e) => set({ annCard: { id: a.id, x: e.clientX, y: e.clientY + 10 } })}
            {...ctxProps(() => annMenu(a), `${k.label} on ${baseName(cwd)}`)}
          >
            <span className="ann-banner-icon">
              <Icon name={k.icon} size={13} />
            </span>
            <span className="ann-banner-kind">{k.label}</span>
            <span className="ann-banner-title">{a.title}</span>
            <span className="ann-banner-meta">
              {authorLabel(a.author)} · {timeAgo(a.updated_at)}
              {a.stale ? ' · may be out of date' : ''}
            </span>
            <Icon name="chevron" size={11} />
          </button>
        );
      })}
    </div>
  );
}

/** The card: the Markdown body, author, time, conversation, Pin and Dismiss. */
export function AnnCard() {
  const c = useStore((s) => s.annCard);
  const [a, setA] = useState<Annotation | null>(null);
  const [err, setErr] = useState('');
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  useEffect(() => {
    setA(null);
    setErr('');
    if (!c) return;
    api.annotation(c.id).then((r) => setA(r.annotation), () => setErr('This annotation is gone.'));
  }, [c]);
  useLayoutEffect(() => {
    if (!c || !ref.current) return setPos(null);
    const r = ref.current.getBoundingClientRect();
    setPos({ left: Math.max(12, Math.min(c.x, window.innerWidth - r.width - 12)), top: Math.max(12, Math.min(c.y, window.innerHeight - r.height - 12)) });
  }, [c, a]);
  const html = useMemo(() => (a?.body ? renderMarkdown(a.body) : ''), [a?.body]);
  if (!c) return null;
  const close = () => set({ annCard: null });
  const k = a ? ANN_KIND[a.kind] ?? ANN_KIND.info : ANN_KIND.info;
  return (
    <div className="ann-layer" onMouseDown={close}>
      <div
        className="ann-card"
        ref={ref}
        role="dialog"
        aria-label={a?.title ?? 'Annotation'}
        style={{ ...(pos ?? { left: c.x, top: c.y, visibility: 'hidden' }), '--ak': k.color } as unknown as React.CSSProperties}
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.key === 'Escape' && close()}
      >
        {!a && !err && <span className="spinner" />}
        {err && <div className="sheet-warn">{err}</div>}
        {a && (
          <>
            <header>
              <span className="ann-card-icon">
                <Icon name={k.icon} size={14} />
              </span>
              <div className="ann-card-title">
                <strong>{a.title}</strong>
                <span className="mono" title={a.path}>
                  {k.label} · {baseName(a.path) || a.path}
                </span>
              </div>
              <button className="icon-btn sm" onClick={close} aria-label="Close">
                <Icon name="x" />
              </button>
            </header>
            {a.stale && (
              <div className="ann-stale">
                <Icon name="clock" size={12} /> The item changed since this was written, so it may be out of date.
              </div>
            )}
            {html ? (
              <div
                className="md ann-body"
                dangerouslySetInnerHTML={{ __html: html }}
                onClick={(e) => {
                  const t = e.target as HTMLElement;
                  if (t.classList.contains('path-link')) {
                    close();
                    setFeature('files');
                    reveal(t.textContent ?? '');
                  }
                }}
              />
            ) : (
              <p className="ann-empty">No details.</p>
            )}
            <footer>
              <span className="ann-meta" title={fmtLong(a.updated_at)}>
                {authorLabel(a.author)} · {timeAgo(a.updated_at)}
              </span>
              {a.thread_id && (
                <button className="btn sm ghost" onClick={() => (close(), openThread(a.thread_id!))}>
                  <Icon name="chat" size={12} /> Conversation
                </button>
              )}
              <button className={'btn sm ghost' + (a.pinned ? ' on' : '')} onClick={() => void flag(a, 'pin', !a.pinned).then(() => setA({ ...a, pinned: !a.pinned }))}>
                <Icon name="pin" size={12} /> {a.pinned ? 'Unpin' : 'Pin'}
              </button>
              <button className="btn sm ghost" onClick={() => void flag(a, 'dismiss', true).then(close)}>
                <Icon name="x" size={12} /> Dismiss
              </button>
              <button className="icon-btn sm" title="More" onClick={(e) => openMenu(e, annMenu(a, { x: e.clientX, y: e.clientY }))}>
                <Icon name="more" />
              </button>
            </footer>
          </>
        )}
      </div>
    </div>
  );
}

/** Toolbar control: show or hide annotations, a second line, and a filter. */
export function AnnToggle() {
  const show = useStore((s) => s.annShow);
  const line = useStore((s) => s.annLine);
  const only = useStore((s) => s.annOnly);
  const count = useStore((s) => s.listings[s.cwd]?.data?.annotations?.length ?? 0);
  return (
    <button
      className={'icon-btn ann-toggle' + (show ? ' on' : '') + (only ? ' filtering' : '')}
      title="Annotations"
      aria-label="Annotations"
      onClick={(e) =>
        openMenu(
          e,
          [
            [
              { label: 'Show annotations', checked: show, run: () => setAnnView({ annShow: !show, annOnly: show ? false : only }) },
              { label: 'Second line under the name', checked: line, disabled: !show, run: () => setAnnView({ annLine: !line }) },
              { label: 'Only annotated items', checked: only, disabled: !show, run: () => setAnnView({ annOnly: !only }) },
            ],
            [
              {
                label: 'Summarize this folder…',
                icon: 'lines',
                run: () => void requestSummary('folders', [getState().cwd], false, true),
              },
            ],
          ],
          count ? `${count} annotation${count === 1 ? '' : 's'} here` : 'Annotations',
        )
      }
    >
      <Icon name="lines" />
      {count > 0 && show && <span className="ann-dot" />}
    </button>
  );
}
