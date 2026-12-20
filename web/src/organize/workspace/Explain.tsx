// Explanation and learning (Claude-first wave 4, WP-C11): Claude's narrative of the proposal (narrative.v1: what each
// folder is, why it is split this way, what was left in place, what it assumed, what it couldn't tell) in Claude's voice,
// and the rules that persist (rule.v2): the ones Claude proposed (they change nothing until you turn them on), the ones
// that are on, with Simulate (what it would match and change) and Forget (every value it set goes; the next revision is
// as if it never existed).
import { useState } from 'react';
import { Button, ClaudeSay, ClaudeTag, Pill } from '../../ui';
import { act, postJ, useShared } from './api';
import { type Organization } from '../../shell/v2store';

interface Narrative {
  summary: { text: string; cites: string[] };
  folders?: { node: string; text: string; cites: string[] }[];
  assumed?: string[];
  couldnt_tell?: string[];
  left_in_place?: string[];
}
interface NarrativeRes {
  narrative: { id: number; revision: number | null; narrative: Narrative; author: string; model: { model: string } | null; at: number } | null;
}

/** Claude's narrative of the proposal; `compact` shows the summary and the counts only. */
export function NarrativeCard({ org, compact = false }: { org: Organization; compact?: boolean }) {
  const { data } = useShared<NarrativeRes>(`/api/v1/organizations/${org.id}/narrative`);
  const n = data?.narrative?.narrative;
  if (!n) return null;
  const list = (title: string, xs?: string[]) =>
    xs?.length ? (
      <>
        <div className="cw-label">{title}</div>
        <ul className="cw-nlist">
          {xs.slice(0, compact ? 2 : 12).map((x, i) => (
            <li key={i}>{x}</li>
          ))}
        </ul>
      </>
    ) : null;
  return (
    <section className="cw cw-narr" aria-label="Claude’s explanation of the proposal">
      <div className="cw-h">
        <ClaudeTag icon="spark">Why it’s organized this way</ClaudeTag>
        <span className="sp" />
        {data?.narrative?.model && <span className="ui-muted cw-fine">{data.narrative.model.model}</span>}
      </div>
      <ClaudeSay>
        <p>{n.summary.text}</p>
      </ClaudeSay>
      {!compact && (n.folders ?? []).length > 0 && (
        <ul className="cw-folders">
          {n.folders!.slice(0, 24).map((f) => (
            <li key={f.node}>
              <code className="ui-ell">{f.node}</code>
              <span>{f.text}</span>
            </li>
          ))}
        </ul>
      )}
      {list('Left in place', n.left_in_place)}
      {list('What I assumed', n.assumed)}
      {list('What I couldn’t tell', n.couldnt_tell)}
    </section>
  );
}

interface Rule2 {
  id: string;
  state: 'proposed' | 'on' | 'off' | 'forgotten';
  name: string;
  sets: Record<string, string>;
  scope?: { kind: string; path?: string };
  measured?: { matched: number; changes: number; precision: number | null; n_labelled: number } | null;
  org?: string | null;
  by?: string;
}
interface Sim {
  matched: number;
  changes: number;
  items: number;
  precision: number | null;
  n_labelled: number;
}

const STATE: Record<Rule2['state'], [string, 'ok' | 'neutral' | 'claude']> = { proposed: ['Claude suggests', 'claude'], on: ['On', 'ok'], off: ['Off', 'neutral'], forgotten: ['Forgotten', 'neutral'] };

/** The rules Claude proposed and the ones that are on: Simulate, Turn on, Turn off, Forget. */
export function RulesCard({ org }: { org?: Organization }) {
  const { data, reload } = useShared<{ rules: Rule2[] }>('/api/v1/rules2');
  const [sim, setSim] = useState<Record<string, Sim>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const rules = data?.rules ?? [];
  if (!rules.length) return null;
  const run = async (r: Rule2, op: 'approve' | 'off' | 'forget' | 'simulate') => {
    setBusy(r.id + op);
    const res = await act(() => postJ<{ simulation?: Sim }>(`/api/v1/rules2/${r.id}/${op}`, org ? { org: org.id } : {}), 'Couldn’t change the rule');
    setBusy(null);
    if (res?.simulation) setSim((s) => ({ ...s, [r.id]: res.simulation! }));
    void reload();
  };
  return (
    <section className="cw" aria-label="Rules">
      <div className="cw-h">
        <ClaudeTag icon="spark">Rules</ClaudeTag>
      </div>
      <ul className="cw-list">
        {rules.map((r) => {
          const m = sim[r.id] ?? r.measured;
          const [word, tone] = STATE[r.state];
          return (
            <li key={r.id} className="cw-lrow cw-rule">
              <span className="t">
                <b>{r.name}</b> <Pill tone={tone}>{word}</Pill>
                {m && (
                  <span className="ui-muted cw-fine">
                    {' '}
                    · matches {m.matched}, would change {m.changes}
                    {m.precision != null ? `, right on ${Math.round(m.precision * 100)} % of ${m.n_labelled} labelled` : ''}
                  </span>
                )}
              </span>
              <span className="a">
                <Button size="xs" variant="ghost" busy={busy === r.id + 'simulate'} onClick={() => void run(r, 'simulate')}>
                  Simulate
                </Button>
                {r.state !== 'on' ? (
                  <Button size="xs" variant="secondary" busy={busy === r.id + 'approve'} onClick={() => void run(r, 'approve')}>
                    Turn on
                  </Button>
                ) : (
                  <Button size="xs" variant="ghost" busy={busy === r.id + 'off'} onClick={() => void run(r, 'off')}>
                    Turn off
                  </Button>
                )}
                <Button size="xs" variant="ghost" busy={busy === r.id + 'forget'} onClick={() => void run(r, 'forget')} aria-label={`Forget ${r.name}`}>
                  Forget
                </Button>
              </span>
            </li>
          );
        })}
      </ul>
      <p className="cw-fine ui-muted">A rule decides what items are, never where they go; it applies to new files in every organization it fits. Forget removes everything it set.</p>
    </section>
  );
}
