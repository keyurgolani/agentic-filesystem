// Evidence on a question (Claude-first wave 4, WP-C10): every question shows what it is about. Images are thumbnails
// (tile numbers when Claude saw them on a contact sheet); documents are redacted snippets, read on this machine for you
// exactly as Claude got them (identifiers blanked out; a sensitive one by name only); folders and projects by name.
import { useEffect, useState } from 'react';
import { Icon, KindGlyph } from '../../icons';
import { thumb, type Question } from './api';

interface Ev {
  ref?: string;
  id?: number;
  sha1?: string;
  path?: string;
  family?: string;
  name?: string;
  snippet?: string;
  why?: string;
}
const cache = new Map<number, Ev[]>();

/** Whether a question carries evidence beyond its photos (documents, folders, projects). */
export const hasTextEvidence = (q: Question) => ((q.meta?.evidence as Ev[] | undefined) ?? []).some((e) => e.family !== 'image');

export function EvidenceList({ q, compact = false }: { q: Question; compact?: boolean }) {
  const meta = (q.meta?.evidence as Ev[] | undefined) ?? [];
  const [ev, setEv] = useState<Ev[] | null>(cache.get(q.id) ?? null);
  useEffect(() => {
    if (!meta.some((e) => e.family === 'document') || cache.has(q.id)) return;
    let live = true;
    fetch(`/api/questions/${q.id}/evidence`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!live || !d) return;
        cache.set(q.id, d.evidence);
        setEv(d.evidence);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [q.id]);
  const list = (ev ?? meta).filter((e) => e.family !== 'image').slice(0, compact ? 2 : 4);
  const imgs = meta.filter((e) => e.family === 'image' && e.sha1);
  if (!list.length && !imgs.length) return null;
  return (
    <div className={'ws-evid' + (compact ? ' compact' : '')} aria-label="What this question is about">
      {imgs.length > 0 && !q.about.some((a) => a.sha1) && (
        <div className="ws-thumbs">
          {imgs.slice(0, 8).map((e) => (
            <img key={e.sha1} src={thumb(e.sha1!)} alt={e.name ?? ''} loading="lazy" />
          ))}
        </div>
      )}
      {list.map((e, i) => (
        <figure key={e.path ?? e.ref ?? i} className="ws-snip">
          <figcaption>
            {e.family === 'document' ? <KindGlyph kind="doc" ext={(e.name ?? '').split('.').pop()?.toLowerCase()} size={14} /> : <Icon name={e.family === 'code' ? 'code' : 'folder'} size={14} />}
            <span className="ui-ell">{e.name ?? e.path?.split('/').pop()}</span>
            {e.ref && <span className="ref ui-num">{e.ref}</span>}
          </figcaption>
          {e.snippet ? <pre className="ui-mono">{e.snippet}</pre> : e.why ? <p className="ui-muted">{e.why.includes('sensitive') ? 'Sensitive: shown by name only' : e.why}</p> : null}
        </figure>
      ))}
    </div>
  );
}
