// "What Claude understands" for a folder (WP-F1, PRODUCT.md §2.2): the kind Understand found for it, the one-line why,
// and how an organization treats it (kept whole, organized as photos, kept as-is…), from the latest files analysis that
// covers it. "That's not right" opens that organization's Understand, where the row's label changes how it is treated
// (a rule for that path). Registered through the inspector's extension point.
import { useEffect, useState } from 'react';
import { Icon } from '../icons';
import { ClaudeAvatar, Tag } from '../ui';
import { registerInspectorPanel, type InspectorPanelProps } from './registry';
import { go, useV2 } from './v2store';

interface Row {
  path: string;
  name: string;
  kind_label: string;
  treatment_label: string;
  why: string;
  source: string;
  scope: string;
  summary?: boolean;
}
const cache = new Map<string, { at: number; row: Row | null }>();

function UnderstandingPanel({ paths }: InspectorPanelProps) {
  const p = paths.length === 1 ? paths[0] : null;
  const [row, setRow] = useState<Row | null>(null);
  const orgs = useV2((s) => s.orgs);
  useEffect(() => {
    setRow(null);
    if (!p) return;
    const hit = cache.get(p);
    if (hit && Date.now() - hit.at < 30_000) return void setRow(hit.row);
    let live = true;
    fetch(`/api/organize/understanding?path=${encodeURIComponent(p)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        const r = d?.row && !d.row.summary ? (d.row as Row) : null;
        cache.set(p, { at: Date.now(), row: r });
        if (live) setRow(r);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [p]);
  if (!p || !row) return null;
  const org = orgs.find((o) => o.scope.folders.includes(row.scope));
  return (
    <section className="insp-sec v2-understand" aria-label="What Claude understands about this folder">
      <div className="insp-claude">
        <h3>
          <ClaudeAvatar size="sm" />
          {row.kind_label}
        </h3>
        <p className="lead">{row.why}</p>
        <div className="foot">
          <Tag>{row.treatment_label}</Tag>
          <span className="ui-muted">{row.source === 'you' ? 'your correction' : row.source === 'model' ? 'a local model' : 'from Understand'}</span>
          {org && (
            <button type="button" className="v2-link clay" onClick={() => go({ view: 'org', id: org.id, stage: 'understand' })}>
              <Icon name="pencil" size={12} /> That’s not right
            </button>
          )}
        </div>
      </div>
    </section>
  );
}

registerInspectorPanel('understanding', UnderstandingPanel, 10);
