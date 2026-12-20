// Read the text in images (Claude-first wave 3, WP-C4): a consent card for the pinned OCR model (PP-OCR, Apache-2.0), the
// one built for this machine (the GPU's server detector, else the small CPU one). Install is the consent; the always-on
// installer service downloads it from the pinned source, verifies every file's sha256 and reports progress. Until it is
// installed, screenshots are read by their pictures only and scans stay "sensitive" (their kind can't be told).
import { useEffect, useState } from 'react';
import { Icon } from '../../icons';
import { Button, ProgressBar } from '../../ui';
import { toolEvents } from '../../store';
import { act, fmtBytes, invalidate, plural, postJ } from './api';

interface Inst {
  id: number;
  entry_id: string;
  state: string;
  progress: number | null;
  result: { error?: string } | null;
}
interface Entry {
  id: string;
  title: string;
  size: number;
  licence: string;
  unlocks: string[];
}

export function ReadTextCard({ captures, scans, compact }: { captures: number; scans?: number; compact?: boolean }) {
  const [entry, setEntry] = useState<Entry | null>(null);
  const [inst, setInst] = useState<Inst | null>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let live = true;
    const load = () =>
      fetch('/api/v1/tools')
        .then((r) => r.json())
        .then((d) => {
          if (!live) return;
          const row = d.worker?.capabilities?.capabilities?.['ocr.recognize'];
          setReady(!!row?.chosen);
          const rec: string | undefined = (row?.recommendations ?? [])[0];
          const e = (d.catalog ?? []).find((x: Entry) => (rec ? x.id === rec : x.unlocks.includes('ocr.recognize'))) ?? null;
          setEntry(e);
          const i = e ? (d.installs ?? []).find((x: Inst) => x.entry_id === e.id) ?? null : null;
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
  if (!entry || (ready && inst?.state !== 'done')) return null;
  const busy = inst && ['approved', 'installing'].includes(inst.state);
  const failed = inst?.state === 'failed';
  const what = [captures ? plural(captures, 'screenshot') : null, scans ? plural(scans, 'scan') : null].filter(Boolean).join(' and ');
  return (
    <section className={'ws-offer readtext' + (compact ? ' compact' : '')} aria-label="Offer: read the text in images">
      <div className="h">
        <span className="ws-offer-ic" aria-hidden="true">
          <Icon name="eyeScan" size={14} />
        </span>
        <b>Read the text in screenshots and scans?</b>
      </div>
      <p>
        {what ? `${what} may hold words that say what ${captures + (scans ?? 0) === 1 ? 'it is' : 'they are'}. ` : ''}A text reader ({entry.title},{' '}
        {fmtBytes(entry.size)}, {entry.licence.split(' (')[0]}) reads them on this machine: a chat, a forwarded poster, a receipt or a statement then goes where it
        belongs, and scans no longer have to be kept away from Claude just because their kind can’t be told. Nothing it reads leaves the machine.
      </p>
      {busy ? (
        <ProgressBar value={inst?.progress != null ? inst.progress / 100 : null} flowing thin label="Installing the text reader" />
      ) : inst?.state === 'done' ? (
        <p className="ws-okline">
          <Icon name="check" size={13} /> Installed. Look again to read them.
        </p>
      ) : (
        <div className="ws-offer-acts">
          <Button
            size="sm"
            variant="primary"
            icon="download"
            onClick={() => void act(() => postJ('/api/v1/tools/installs', { entry_id: entry.id, decision: 'approved' }), 'Couldn’t start the install')}
          >
            {failed ? 'Try again' : 'Install'}
          </Button>
          <span className="ui-muted" style={{ fontSize: 12 }}>
            {failed ? inst?.result?.error ?? 'The download failed.' : 'Install is your consent; every file is checked against a pinned checksum.'}
          </span>
        </div>
      )}
    </section>
  );
}
