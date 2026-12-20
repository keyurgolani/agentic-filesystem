// GeoNames portability (wave 3): a data file its source republishes (the city list, daily) no longer matches the pinned
// copy. Nothing was installed: the installer kept the download by its checksum, and this asks the admin to approve that
// exact file (its size, its date and its sha256, which the approval is bound to), or not.
import { useState } from 'react';
import { Icon } from '../icons';
import { Button } from './Button';

export interface Observed {
  sha256: string;
  size: number | null;
  last_modified: string | null;
  url?: string | null;
}

export function ChecksumAsk({ id, observed, title, onDone }: { id: number; observed: Observed; title: string; onDone?: () => void }) {
  const [busy, setBusy] = useState<null | 'approve' | 'decline'>(null);
  const [err, setErr] = useState<string | null>(null);
  const date = observed.last_modified ? new Date(observed.last_modified) : null;
  const decide = async (decision: 'approve' | 'decline') => {
    setBusy(decision);
    setErr(null);
    try {
      const r = await fetch(`/api/v1/tools/installs/${id}/checksum`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ decision, sha256: observed.sha256 }) });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
      onDone?.();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="ui-checksum" role="group" aria-label={`Approve the new ${title} file`}>
      <p>
        <Icon name="shieldCheck" size={14} /> The source publishes a new {title} file every day, so today’s copy doesn’t match the one pinned in the app.
        Nothing was installed. This copy is {observed.size ? `${(observed.size / 1e6).toFixed(1)} MB` : 'a new file'}
        {date && !Number.isNaN(date.getTime()) ? `, published ${date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}` : ''}; its checksum is
      </p>
      <code className="sum">{observed.sha256.slice(0, 16)}…{observed.sha256.slice(-8)}</code>
      <div className="acts">
        <Button size="sm" variant="primary" icon="check" busy={busy === 'approve'} disabled={!!busy} onClick={() => void decide('approve')}>
          Approve this exact file
        </Button>
        <Button size="sm" variant="ghost" busy={busy === 'decline'} disabled={!!busy} onClick={() => void decide('decline')}>
          Not now
        </Button>
      </div>
      {err && <p className="err">{err}</p>}
    </div>
  );
}
