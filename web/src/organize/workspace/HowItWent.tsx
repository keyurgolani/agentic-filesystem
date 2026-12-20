// How an organization went (Claude-first wave 4, WP-C13b, WP-C14b): on Done, the audit badge ("Audited 100 placements:
// 96 right, 90–99 %"), corrections per 100 items, questions and how many items an answer decided, revisions to approval,
// cost against the estimate, what Claude saw, and drift; then what was left in place and why, and what Claude never looked
// at because it is sensitive (names only, read on this machine for you).
import { useState } from 'react';
import { Icon } from '../../icons';
import { Button, ClaudeTag, Pill } from '../../ui';
import { useShared } from './api';
import { type Organization } from '../../shell/v2store';

interface Metrics {
  corrections: { items: number; n: number; per_100: number; by_facet: Record<string, { n: number; per_100: number }> } | null;
  audit: { checked: number; right: number; interval: [number, number] | null; line: string | null } | null;
  questions: { asked: number; answered: number; skipped: number; reach_median: number | null };
  revisions: { count: number; approved: number | null };
  cost: { usd: number; estimate_usd: number | null; api_equivalent: boolean };
  seen: string;
  drift: { facet: string; rate: number; demoted: boolean }[];
}
interface Left {
  units: { name: string; path: string; kind: string | null }[];
  n_units: number;
  protected: number;
  local_only: number;
  app_owned: number;
  sensitive: { name: string; folder: string; why: string }[];
  n_sensitive: number;
}

const FACET: Record<string, string> = { category: 'photo categories', doc_type: 'document types', placement: 'placements', entity: 'organisations', subject_person: 'people', period: 'dates' };

/** The audit as a badge: "Audited 100 placements: 96 right (90–99 %)". */
export function AuditBadge({ audit }: { audit: Metrics['audit'] }) {
  if (!audit?.checked) return null;
  const iv = audit.interval;
  const tone = iv && iv[0] >= 0.9 ? 'ok' : iv && iv[0] >= 0.8 ? 'warn' : 'danger';
  return (
    <Pill tone={tone} className="ws-audit">
      Audited {audit.checked} placements: {audit.right} right{iv ? ` (${Math.round(iv[0] * 100)}–${Math.round(iv[1] * 100)} %)` : ''}
    </Pill>
  );
}

export function HowItWent({ org }: { org: Organization }) {
  const { data } = useShared<{ metrics: Metrics }>(`/api/v1/organizations/${org.id}/metrics`);
  const m = data?.metrics;
  if (!m) return null;
  const rows: [string, string][] = [];
  if (m.corrections)
    rows.push(['Your corrections', `${m.corrections.per_100} per 100 items${Object.keys(m.corrections.by_facet).length ? ` (${Object.entries(m.corrections.by_facet).slice(0, 3).map(([k, v]) => `${FACET[k] ?? k} ${v.n}`).join(', ')})` : ''}`]);
  if (m.questions.asked)
    rows.push(['Questions', `${m.questions.asked} asked${m.questions.skipped ? `, ${m.questions.skipped} skipped` : ''}${m.questions.reach_median ? `; an answer decided ${m.questions.reach_median} items (median)` : ''}`]);
  if (m.revisions.count) rows.push(['Revisions', m.revisions.approved ? `you approved revision ${m.revisions.approved}` : `${m.revisions.count}`]);
  if (m.cost.usd) rows.push(['Cost', `$${m.cost.usd.toFixed(2)}${m.cost.estimate_usd ? ` (estimated $${m.cost.estimate_usd.toFixed(2)})` : ''}${m.cost.api_equivalent ? ', API-equivalent on your plan' : ''}`]);
  rows.push(['What Claude saw', m.seen === 'Nothing yet' ? 'names and dates only' : m.seen]);
  const drift = m.drift.filter((d) => d.demoted);
  return (
    <section className="ws-how" aria-label="How it went">
      <div className="ws-how-h">
        <ClaudeTag icon="spark">How it went</ClaudeTag>
        <AuditBadge audit={m.audit} />
      </div>
      <dl>
        {rows.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      {drift.length > 0 && (
        <p className="ws-how-drift" role="note">
          <Icon name="info" size={14} /> You corrected {drift.map((d) => `${FACET[d.facet] ?? d.facet} (${Math.round(d.rate * 100)} %)`).join(' and ')} often over the last organizations: I now ask, or list them under What I’m assuming, instead of filing them on my own until it holds.
        </p>
      )}
    </section>
  );
}

/** What was left in place and why, and what Claude never looked at because it is sensitive. */
export function LeftInPlace({ org }: { org: Organization }) {
  const { data } = useShared<{ left: Left }>(`/api/v1/organizations/${org.id}/left`);
  const [all, setAll] = useState(false);
  const l = data?.left;
  if (!l) return null;
  const other = [
    l.protected ? `${l.protected} protected file${l.protected === 1 ? '' : 's'} (never read)` : null,
    l.app_owned ? `${l.app_owned} folder${l.app_owned === 1 ? '' : 's'} another app manages` : null,
    l.local_only ? `${l.local_only} Local only folder${l.local_only === 1 ? '' : 's'}` : null,
  ].filter((x): x is string => !!x);
  if (!l.n_units && !other.length && !l.n_sensitive) return null;
  const shown = all ? l.sensitive : l.sensitive.slice(0, 8);
  return (
    <section className="ws-left" aria-label="Left in place, and not looked at">
      {(l.n_units > 0 || other.length > 0) && (
        <>
          <h4>Left in place</h4>
          <ul>
            {l.units.slice(0, 8).map((u) => (
              <li key={u.path}>
                <Icon name="folder" size={13} /> <b>{u.name}</b> <span className="ui-muted">kept whole{u.kind ? ` (${u.kind})` : ''}</span>
              </li>
            ))}
            {l.n_units > 8 && <li className="ui-muted">… {l.n_units - 8} more kept whole</li>}
            {other.map((x) => (
              <li key={x} className="ui-muted">
                {x}
              </li>
            ))}
          </ul>
        </>
      )}
      {l.n_sensitive > 0 && (
        <>
          <h4>Not looked at (sensitive)</h4>
          <p className="ui-muted">Filed by local rules only; Claude never saw them.</p>
          <ul aria-label="Sensitive items Claude did not look at">
            {shown.map((x, i) => (
              <li key={i}>
                <Icon name="key" size={13} /> <span className="ui-ell">{x.name}</span> <span className="ui-muted ui-ell">{x.folder === '.' ? '' : x.folder}</span>
              </li>
            ))}
          </ul>
          {l.sensitive.length > 8 && (
            <Button size="xs" variant="ghost" onClick={() => setAll(!all)}>
              {all ? 'Show fewer' : `Show all ${l.n_sensitive}`}
            </Button>
          )}
        </>
      )}
    </section>
  );
}
