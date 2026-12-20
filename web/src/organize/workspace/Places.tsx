// The offline place names (decision 7): a consent card for the pinned GeoNames city list. Install is the consent;
// the always-on installer service downloads it from the pinned source, verifies its sha256 and reports progress.
// Until it is installed, event names come from the dates (and Immich's city when it has the photo).
import { useEffect, useState } from 'react';
import { Icon } from '../../icons';
import { Button, ProgressBar } from '../../ui';
import { ChecksumAsk, type Observed } from '../../ui/ChecksumAsk';
import { toolEvents } from '../../store';
import { act, fmtBytes, invalidate, plural, postJ } from './api';

const ENTRY = 'geonames-cities1000';
interface Inst {
  id: number;
  entry_id: string;
  state: string;
  progress: number | null;
  result: { error?: string; bytes?: number; total?: number; observed?: Observed } | null;
}

export function PlacesCard({ located, compact }: { located: number; compact?: boolean }) {
  const [entry, setEntry] = useState<{ size: number; licence: string } | null>(null);
  const [inst, setInst] = useState<Inst | null>(null);
  useEffect(() => {
    let live = true;
    const load = () =>
      fetch('/api/v1/tools')
        .then((r) => r.json())
        .then((d) => {
          if (!live) return;
          const e = (d.catalog ?? []).find((x: { id: string }) => x.id === ENTRY);
          setEntry(e ? { size: e.size, licence: e.licence } : null);
          const i = (d.installs ?? []).find((x: Inst) => x.entry_id === ENTRY) ?? null;
          setInst(i);
          if (i?.state === 'done') invalidate();
        })
        .catch(() => {});
    void load();
    const on = () => void load();
    toolEvents.add(on);
    const t = setInterval(load, 4000);
    return () => {
      live = false;
      toolEvents.delete(on);
      clearInterval(t);
    };
  }, []);
  if (!entry) return null;
  const busy = inst && ['approved', 'installing'].includes(inst.state);
  const failed = inst?.state === 'failed';
  return (
    <section className={'ws-offer places' + (compact ? ' compact' : '')} aria-label="Offer: place names offline">
      <div className="h">
        <span className="ws-offer-ic" aria-hidden="true">
          <Icon name="pin" size={14} />
        </span>
        <b>Name places offline?</b>
      </div>
      <p>
        {plural(located, 'photo')} {located === 1 ? 'has' : 'have'} a location. A list of the world’s towns and cities ({fmtBytes(entry.size)}, GeoNames, CC BY 4.0) names events like “Lake Tahoe · Jul 2024” on this machine. Until then I name them from the dates.
      </p>
      {inst?.state === 'needs_checksum' && inst.result?.observed ? (
        <ChecksumAsk id={inst.id} observed={inst.result.observed} title="city list" onDone={() => invalidate()} />
      ) : busy ? (
        <ProgressBar value={inst?.progress != null ? inst.progress / 100 : null} flowing thin label="Installing the place names" />
      ) : inst?.state === 'done' ? (
        <p className="ws-okline">
          <Icon name="check" size={13} /> Installed. Event names are updating.
        </p>
      ) : (
        <div className="ws-offer-acts">
          <Button
            size="sm"
            variant="primary"
            icon="download"
            onClick={() => void act(() => postJ('/api/v1/tools/installs', { entry_id: ENTRY, decision: 'approved' }), 'Couldn’t start the install')}
          >
            {failed ? 'Try again' : 'Install'}
          </Button>
          <span className="ui-muted" style={{ fontSize: 12 }}>
            {failed ? inst?.result?.error ?? 'The download failed.' : 'Install is your consent; it’s checked against a pinned checksum.'}
          </span>
        </div>
      )}
    </section>
  );
}
