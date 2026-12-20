// Inline questions (PRODUCT.md §4.3 Refine, §7): a question that belongs to one part of the proposal shows on that
// part (a folder row on Understand, a node in Propose, an event after a split) instead of a global place. The questions
// are the organization's (the same set Clarify asks); the answer goes through the organization, becomes a rule and the
// proposal changes at once.
import { useState } from 'react';
import { m } from 'motion/react';
import { Icon } from '../../icons';
import { Button, ByClaude } from '../../ui';
import { snappy, fade, useReduced } from '../../motion';
import { toast } from '../../store';
import type { Organization } from '../../shell/v2store';
import { act, postJ, setOrg, useShared, type ClarifySet, type Question } from './api';
import { codeText } from './Clarify';

/** The organization's open questions (shared: one request for every inline card on the page). */
export function useOrgQuestions(org: Organization) {
  return useShared<ClarifySet>(`/api/v1/organizations/${org.id}/questions`);
}

/** The open question about one node: its meta.node, its folder, or (photos) its event. */
export function questionFor(set: ClarifySet | null, node: { path?: string; event?: string }) {
  const all = [...(set?.questions ?? []), ...(set?.assumed ?? [])];
  return (
    all.find(
      (q) =>
        (node.path && ((q.meta as { node?: string })?.node === node.path || (q.template === 'F1' && q.folder === node.path))) ||
        (node.event && (q.meta as { event?: string })?.event === node.event),
    ) ?? null
  );
}

export function InlineQuestion({ org, q, compact = false }: { org: Organization; q: Question; compact?: boolean }) {
  const reduced = useReduced();
  const [busy, setBusy] = useState(false);
  const answer = async (value: unknown, label: string) => {
    setBusy(true);
    const r = await act(() => postJ<{ organization: Organization }>(`/api/v1/organizations/${org.id}/answer`, { question: q.id, value, state: 'answered' }), 'Couldn’t save the answer');
    setBusy(false);
    if (r) {
      setOrg(r.organization);
      toast(`Saved: ${label}`, { tone: 'ok', detail: 'It’s a rule for this folder; the proposal follows it.' });
    }
  };
  return (
    <m.div
      className={'ws-iq' + (compact ? ' compact' : '')}
      role="group"
      aria-label={`Question: ${q.prompt.replace(/`/g, '')}`}
      initial={reduced ? { opacity: 0 } : { opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={reduced ? fade : snappy}
    >
      <div className="ws-iq-h">
        <span className="ui-cav sm" aria-hidden="true">
          <Icon name="spark" size={12} />
        </span>
        <b>{codeText(q.prompt)}</b>
      </div>
      {q.why && !compact && <p className="ws-iq-why">{q.why}</p>}
      <div className="ws-iq-opts">
        {q.options.map((o) => (
          <Button
            key={String(o.value)}
            size="sm"
            variant={o.value === q.proposed ? 'claude' : 'secondary'}
            disabled={busy || !!o.disabled}
            title={o.hint ?? undefined}
            onClick={() => void answer(o.value, o.label)}
          >
            {o.label}
            {o.value === q.proposed && <span className="ws-iq-rec">suggested</span>}
          </Button>
        ))}
      </div>
      {!compact && (
        <p className="ws-iq-foot">
          <ByClaude>Until you answer</ByClaude> I use the suggested answer; you can change it any time.
        </p>
      )}
    </m.div>
  );
}
