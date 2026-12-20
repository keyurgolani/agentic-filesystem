// Duplicates: exact and near-identical copies (space to free), and similar-shot stacks (never freed).
import { useEffect, useState } from 'react';
import type React from 'react';
import { Icon } from '../icons';
import { toast } from '../store';
import { fmtBytes } from '../util';
import { papi, type PDupGroup, type PPhoto, type PStack } from './papi';
import { loadBoard, setView, useP } from './pstore';
import { Empty, plural, Thumb } from './ui';
import { openViewer } from './FolderSheet';

type Data = { groups: PDupGroup[]; stacks: PStack[]; free_bytes: number; exact: number; near: number };

export function Duplicates() {
  const jobId = useP((s) => s.jobId)!;
  const rev = useP((s) => s.rev);
  const [tab, setTab] = useState<'copies' | 'similar'>('copies');
  const [data, setData] = useState<Data | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    papi.duplicates(jobId).then(setData, () => setData({ groups: [], stacks: [], free_bytes: 0, exact: 0, near: 0 }));
  }, [jobId, rev, tick]);

  const keep = async (g: PDupGroup, p: PPhoto) => {
    if (g.keep === p.id) return;
    try {
      await papi.keep(jobId, p.id);
      setTick((t) => t + 1);
      void loadBoard();
      toast('Keeping this copy', { tone: 'ok', detail: p.path, ms: 2400 });
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Failed', { tone: 'warn' });
    }
  };

  return (
    <div className="p-dups">
      <header className="p-sheet-head">
        <button className="icon-btn" title="Back to the board" onClick={() => setView('board')}>
          <Icon name="back" />
        </button>
        <span className="p-sheet-swatch dup">
          <Icon name="copy" size={14} />
        </span>
        <div className="p-sheet-title">
          <h2>Duplicates</h2>
          <span>
            {data
              ? `${plural(data.exact, 'exact copy group', 'exact copy groups')}, ${plural(data.near, 'near-identical group')} · ${fmtBytes(data.free_bytes)} to free`
              : 'Loading…'}
          </span>
        </div>
        <div className="seg sm">
          <button className={tab === 'copies' ? 'on' : ''} onClick={() => setTab('copies')}>
            Copies {data ? <span className="p-tab-n">{data.groups.length}</span> : null}
          </button>
          <button className={tab === 'similar' ? 'on' : ''} onClick={() => setTab('similar')}>
            Similar shots {data ? <span className="p-tab-n">{data.stacks.length}</span> : null}
          </button>
        </div>
      </header>
      <div className="p-selbar hint">
        {tab === 'copies' ? (
          <>
            <Icon name="info" size={13} /> Exact copies share a SHA-1; near-identical ones are re-saves or resizes (pHash). The best copy stays: largest, with
            EXIF and GPS, not a WhatsApp re-compress. Click another copy to keep it instead.
          </>
        ) : (
          <>
            <Icon name="layers" size={13} /> Shots of the same moment (same camera, within 5 minutes, nearly the same picture). They stay together and
            never count as space to free. The star is the sharpest, best-exposed one.
          </>
        )}
      </div>
      <div className="p-scroll">
        {!data && (
          <div className="list-empty">
            <span className="spinner" />
          </div>
        )}
        {data && tab === 'copies' && data.groups.length === 0 && <Empty icon="check" title="No copies found" />}
        {data && tab === 'similar' && data.stacks.length === 0 && <Empty icon="layers" title="No similar-shot stacks" />}
        <div className="p-dup-list">
          {data && tab === 'copies' && data.groups.slice(0, 400).map((g) => <GroupCard key={g.keep} g={g} onKeep={(p) => void keep(g, p)} />)}
          {data && tab === 'similar' && data.stacks.slice(0, 400).map((s) => <StackCard key={s.top} s={s} />)}
        </div>
      </div>
    </div>
  );
}

function Facts({ p }: { p: PPhoto }) {
  return (
    <span className="p-facts">
      <span className="mono">
        {p.width}×{p.height}
      </span>
      <span className="mono">{fmtBytes(p.size)}</span>
      {p.has_exif && (
        <span className="p-fact ok" title="Has camera EXIF">
          EXIF
        </span>
      )}
      {p.gps && (
        <span className="p-fact ok" title="Has GPS">
          <Icon name="pin" size={10} /> GPS
        </span>
      )}
      {p.whatsapp && (
        <span className="p-fact warn" title="WhatsApp re-compress">
          WhatsApp
        </span>
      )}
    </span>
  );
}

function GroupCard({ g, onKeep }: { g: PDupGroup; onKeep: (p: PPhoto) => void }) {
  return (
    <section className="p-dup">
      <header>
        <span className={'p-dup-kind ' + g.kind}>{g.kind === 'exact' ? 'Exact copies' : 'Near-identical'}</span>
        <span>{plural(g.members.length, 'file')}</span>
        <span className="p-dup-free">{fmtBytes(g.bytes)} to free</span>
      </header>
      <div className="p-dup-row">
        {g.members.map((p, i) => {
          const isKeep = p.id === g.keep;
          return (
            <div key={p.id} className={'p-dup-item' + (isKeep ? ' keep' : '')}>
              <button className="p-dup-img" onClick={() => onKeep(p)} onDoubleClick={() => openViewer(g.members, i)} title={isKeep ? 'Kept' : 'Keep this copy instead'}>
                <Thumb p={p} />
                <span className="p-dup-badge">{isKeep ? <><Icon name="check" size={11} /> Keep</> : 'Set aside'}</span>
              </button>
              <span className="p-dup-path mono" title={p.path}>
                {p.path.split('/').slice(-2).join('/')}
              </span>
              <Facts p={p} />
            </div>
          );
        })}
      </div>
    </section>
  );
}

function StackCard({ s }: { s: PStack }) {
  return (
    <section className="p-dup stack">
      <header>
        <span className="p-dup-kind similar">Similar shots</span>
        <span>{plural(s.members.length, 'shot')}</span>
        <span className="p-muted">{s.members[0]?.camera ?? ''}</span>
        <span className="p-muted">{s.members[0]?.taken?.slice(0, 16) ?? ''}</span>
      </header>
      <div className="p-dup-row">
        {s.members.map((p, i) => (
          <div key={p.id} className={'p-dup-item' + (p.id === s.top ? ' top' : '')}>
            <button className="p-dup-img" onClick={() => openViewer(s.members, i)} title="Open">
              <Thumb p={p} />
              {p.id === s.top && (
                <span className="p-dup-badge top">
                  <Icon name="star" size={11} fill /> Top pick
                </span>
              )}
            </button>
            <span className="p-facts">
              <span className="mono" style={{ '--w': `${Math.min(100, Math.log1p(p.sharp ?? 0) * 12)}%` } as React.CSSProperties} title="Sharpness">
                sharp {Math.round(p.sharp ?? 0)}
              </span>
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}
