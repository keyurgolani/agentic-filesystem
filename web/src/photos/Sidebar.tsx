// Sidebar pieces for organizers: recent organizer runs, and the open board's folders.
import { useEffect } from 'react';
import type React from 'react';
import { Icon } from '../icons';
import { setFeature, useStore } from '../store';
import { baseName, fmtCount } from '../util';
import { ACTIVE, forgetJob, openJob, openPhotosHome, setP, setView, useP } from './pstore';
import { nudgeOrganizers, startOrganizers, useOrganizers, type OrganizerRow, type OrgStatus } from '../organize/ostatus';
import { openFilesOrganizer, useF } from '../organize/fstore';
import { ctxProps } from '../menu';
import { navigate } from '../store';
import { openQuestions } from '../questions/qstore';
import { SPECIAL } from './ui';
import { SideSection } from '../components/Chrome';

const STATUS_TEXT: Record<OrgStatus, string> = { running: 'Running', needs_you: 'Needs you', done: 'Done', failed: 'Failed' };
const STATUS_CLASS: Record<OrgStatus, string> = { running: 'working', needs_you: 'needs_input', done: 'done', failed: 'failed' };

/** "Comparing 1,049 of 1,814 files" -> "58%"; "Scanning · 4,013 files" -> "Scanning" (the full line is the tooltip). */
function shortDetail(d: string): string {
  const m = /([\d,]+) of ([\d,]+)/.exec(d);
  if (m) {
    const total = Number(m[2].replace(/,/g, ''));
    return total ? `${Math.min(99, Math.floor((Number(m[1].replace(/,/g, '')) / total) * 100))}%` : '';
  }
  return d.split(/[ ·]/)[0];
}

/** Running: a spinner; the others a coloured dot (the conversations' colours); the detail on hover. */
function OrgState({ o }: { o: OrganizerRow }) {
  return (
    <span className={`org-state st-${STATUS_CLASS[o.status]}`} title={`${STATUS_TEXT[o.status]} · ${o.detail}`} aria-label={`${STATUS_TEXT[o.status]}: ${o.detail}`}>
      {o.status === 'running' ? <span className="spinner xs" /> : o.status === 'done' ? <Icon name="check" size={11} /> : o.status === 'failed' ? <Icon name="alert" size={11} /> : <span className="status-dot" />}
      <span className="org-state-text">{o.status === 'done' ? '' : o.status === 'running' ? shortDetail(o.detail) : STATUS_TEXT[o.status]}</span>
    </span>
  );
}

export function OrganizerPlaces() {
  const feature = useStore((s) => s.feature);
  const jobId = useP((s) => s.jobId);
  const view = useP((s) => s.view);
  const folderKey = useP((s) => s.folderKey);
  const board = useP((s) => s.board);
  const filesFolder = useF((s) => s.folder);
  const { rows } = useOrganizers();
  useEffect(() => startOrganizers(), []);
  const inPhotos = feature === 'photos';
  return (
    <SideSection
      title="Organizers"
      action={
        <button className="icon-btn xs" title="Organize photos in a folder…" onClick={() => (setFeature('photos'), openPhotosHome(true))}>
          <Icon name="plus" size={13} />
        </button>
      }
    >
      {rows.slice(0, 8).map((o) => {
        if (o.kind === 'files') {
          const on = feature === 'organize' && filesFolder === o.folder;
          return (
            <div key={`f${o.id}`} className="side-org">
              <button
                className={'side-item side-org-item' + (on ? ' active' : '')}
                onClick={() => void openFilesOrganizer(o.folder)}
                title={`Files organizer · ${o.folder} · ${STATUS_TEXT[o.status]}: ${o.detail}`}
                {...ctxProps(
                  () => [
                    [
                      { label: 'Open', icon: 'folders', run: () => void openFilesOrganizer(o.folder) },
                      { label: 'Show the folder in Files', icon: 'open', run: () => (setFeature('files'), navigate(o.folder)) },
                      { label: 'Questions about this folder…', icon: 'question', run: () => void openQuestions({ organizer: 'files', folder: o.folder }) },
                    ],
                  ],
                  baseName(o.folder),
                )}
              >
                <span className="org-badge files">
                  <Icon name="folders" size={12} />
                </span>
                <span className="side-label">{baseName(o.folder)}</span>
                <OrgState o={o} />
              </button>
            </div>
          );
        }
        const on = inPhotos && jobId === o.id && view !== 'home';
        return (
          <div key={`p${o.id}`} className="side-org">
            <button
              className={'side-item side-org-item' + (on ? ' active' : '')}
              onClick={() => {
                setFeature('photos');
                openJob(o.id);
              }}
              title={`Photos organizer · ${o.folder} · ${STATUS_TEXT[o.status]}: ${o.detail}`}
              {...ctxProps(
                () => [
                  [
                    { label: 'Open', icon: 'photo', run: () => (setFeature('photos'), openJob(o.id)) },
                    { label: 'Show the folder in Files', icon: 'open', run: () => (setFeature('files'), navigate(o.folder)) },
                    { label: 'Questions about these photos…', icon: 'question', run: () => (setFeature('photos'), openJob(o.id), void openQuestions({ organizer: 'photos', job: o.id })) },
                  ],
                  [
                    {
                      label: 'Forget this organizer',
                      icon: 'trash',
                      danger: true,
                      run: () => window.confirm(`Forget the photos organizer for ${baseName(o.folder)}? The analysis cache stays; nothing on disk changes.`) && void forgetJob(o.id).then(() => nudgeOrganizers(50)),
                    },
                  ],
                ],
                baseName(o.folder),
              )}
            >
              <span className="org-badge photos">
                <Icon name="photo" size={12} />
              </span>
              <span className="side-label">{baseName(o.folder)}</span>
              <OrgState o={o} />
            </button>
            {on && board && (
              <div className="side-cats">
                {board.folders
                  .filter((f) => f.count > 0)
                  .map((f) => (
                    <button
                      key={f.key}
                      className={'side-cat' + (view === 'folder' && folderKey === f.key ? ' active' : '')}
                      style={{ '--c': f.color } as React.CSSProperties}
                      onClick={() => setView('folder', f.key)}
                    >
                      <i />
                      <span>{f.name}</span>
                      <span className="mono">{fmtCount(f.count)}</span>
                    </button>
                  ))}
                {board.unsure.count > 0 && (
                  <button className={'side-cat' + (view === 'review' ? ' active' : '')} style={{ '--c': SPECIAL.unsure.color } as React.CSSProperties} onClick={() => setView('review')}>
                    <i />
                    <span>Unsure</span>
                    <span className="mono">{fmtCount(board.unsure.count)}</span>
                  </button>
                )}
                {board.totals.duplicates > 0 && (
                  <button className={'side-cat' + (view === 'duplicates' ? ' active' : '')} style={{ '--c': SPECIAL.duplicates.color } as React.CSSProperties} onClick={() => setView('duplicates')}>
                    <i />
                    <span>Duplicates</span>
                    <span className="mono">{fmtCount(board.totals.duplicates)}</span>
                  </button>
                )}
                <button className="side-cat edit" onClick={() => setP({ manageOpen: true })}>
                  <Icon name="sliders" size={12} />
                  <span>Edit folders…</span>
                </button>
              </div>
            )}
          </div>
        );
      })}
      {rows.length === 0 && (
        <div className="side-note">
          Right-click a folder → <b>Organize files here…</b> or <b>Organize photos here…</b>, or press + to pick one.
        </div>
      )}
    </SideSection>
  );
}

export function PhotosStatus() {
  const job = useP((s) => s.board?.job ?? null);
  const active = !!job && ACTIVE.has(job.status);
  return (
    <div className={'index-status' + (active ? ' busy' : '')}>
      <span className="index-dot" />
      <span className="index-text">
        {job ? (active ? `Analysing · ${fmtCount(job.counts.done ?? 0)} of ${fmtCount(Math.max(0, (job.counts.photos ?? 0) - (job.counts.small ?? 0)))}` : `Photos · ${job.status}`) : 'Photos organizer'}
      </span>
    </div>
  );
}
