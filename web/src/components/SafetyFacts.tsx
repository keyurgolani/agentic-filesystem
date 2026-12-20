// What integrations say about a plan before it is approved (INTEGRATIONS §4): what stays where it is
// (seeding, another app's folder, a protecting service that can't be asked), what syncs to other devices,
// and the safety net (restorable from a snapshot). Facts only make plans more careful.
import { useEffect, useState } from 'react';
import { Icon } from '../icons';
import { shortPath } from '../util';

interface Facts {
  blocked: { src: string; reason: string; kind: 'owned' | 'in_use' | 'unverified' }[];
  overridden?: number;
  acks?: string[];
  facts: {
    snapshot?: { checked: number; restorable: number; label: string | null };
    synced?: { by: string; label: string; folder?: string; devices?: number }[];
    error?: string;
  } | null;
}

export function SafetyFacts({ planId, ops, admin = true }: { planId?: string; ops?: unknown[]; admin?: boolean }) {
  const [f, setF] = useState<Facts | null>(null);
  const [busy, setBusy] = useState(false);
  const key = planId ?? JSON.stringify((ops ?? []).slice(0, 50));
  useEffect(() => {
    let alive = true;
    const req = planId
      ? fetch(`/api/v1/plans/${planId}/facts`)
      : fetch('/api/v1/plans/preview-facts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ops: ops ?? [] }) });
    req
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => alive && setF(d))
      .catch(() => alive && setF(null));
    return () => {
      alive = false;
    };
  }, [key]);
  if (!f) return null;
  const snap = f.facts?.snapshot?.label;
  const synced = f.facts?.synced ?? [];
  const unverified = f.blocked.filter((b) => b.kind === 'unverified');
  if (!f.blocked.length && !snap && !synced.length) return null;
  const anyway = async () => {
    if (!planId || !window.confirm('Apply anyway? A protecting service could not be asked, so a file there may be in use (seeding, syncing). This is logged.')) return;
    setBusy(true);
    await fetch(`/api/v1/plans/${planId}/ack`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'unverified' }) }).catch(() => {});
    setBusy(false);
    setF({ ...f, blocked: f.blocked.filter((b) => b.kind !== 'unverified'), acks: [...(f.acks ?? []), 'unverified'] });
  };
  return (
    <div className="safety-facts">
      {f.blocked.slice(0, 6).map((b) => (
        <div key={b.src} className="sheet-warn">
          <Icon name="alert" size={12} /> Stays where it is: <span className="mono">{shortPath(b.src, 3)}</span>. {b.reason}
        </div>
      ))}
      {f.blocked.length > 6 && <div className="sheet-warn">and {f.blocked.length - 6} more that stay where they are</div>}
      {admin && planId && unverified.length > 0 && (
        <button className="btn ghost" disabled={busy} onClick={() => void anyway()}>
          Apply anyway…
        </button>
      )}
      {synced.map((s) => (
        <div key={(s.folder ?? '') + s.by} className="sheet-warn">
          <Icon name="sync" size={12} /> {s.label}
          {s.folder ? <> (<span className="mono">{shortPath(s.folder, 3)}</span>)</> : null}. Approving asks you to confirm.
        </div>
      ))}
      {snap && (
        <div className="p-muted">
          <Icon name="undo" size={12} /> {snap}.
        </div>
      )}
    </div>
  );
}
