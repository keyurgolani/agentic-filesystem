// Photos: toolbar, the folder picker (home) and the view switch.
import { useEffect, useMemo, useState } from 'react';
import { api, type Entry } from '../api';
import { Icon, KindIcon } from '../icons';
import { getState, navigate, set as setMain, setFeature, useStore } from '../store';
import { baseName, fmtBytes, fmtCount, parentOf, shareOf, shortPath, sortEntries } from '../util';
import { ClaudeButton } from '../components/Chrome';
import { QuestionsButton } from '../questions/QuestionStack';
import { papi, type PSuggest } from './papi';
import { analyse, ACTIVE, isActive, openJob, setSearch, setView, useP, type PView } from './pstore';
import { Board } from './Board';
import { FolderSheet, SearchResults } from './FolderSheet';
import { Review } from './Review';
import { Duplicates } from './Duplicates';
import { Empty, plural } from './ui';

// Private folders (PHOTO_WARN_PREFIXES on the server): left out of suggestions, a warning when chosen.
const warnFor = (p: string) => getState().warnPrefixes.find((w) => p === w || p.startsWith(w + '/'));

export function PhotosMain() {
  const view = useP((s) => s.view);
  const jobId = useP((s) => s.jobId);
  return (
    <>
      <PhotosToolbar />
      <div className={'p-area p-view-' + view}>
        {view === 'home' || !jobId ? (
          <Home />
        ) : view === 'board' ? (
          <Board />
        ) : view === 'folder' ? (
          <FolderSheet />
        ) : view === 'review' ? (
          <Review />
        ) : view === 'duplicates' ? (
          <Duplicates />
        ) : (
          <SearchResults />
        )}
      </div>
    </>
  );
}

function PhotosToolbar() {
  const isMobile = useStore((s) => s.isMobile);
  const view = useP((s) => s.view);
  const jobId = useP((s) => s.jobId);
  const board = useP((s) => s.board);
  const job = useP((s) => s.jobs.find((j) => j.id === s.jobId) ?? s.board?.job ?? null);
  const unsure = board?.totals.unsure ?? 0;
  const dups = (board?.totals.duplicate_groups ?? 0) + (board?.totals.stacks ?? 0);
  const tabs: [PView, string, string, number | null][] = [
    ['board', 'Board', 'grid', null],
    ['review', 'Review', 'target', unsure || null],
    ['duplicates', 'Duplicates', 'copy', dups || null],
  ];
  return (
    <header className="toolbar p-toolbar">
      {isMobile && (
        <button className="icon-btn" title="Menu" onClick={() => setMain({ sidebarOpen: true })}>
          <Icon name="menu" />
        </button>
      )}
      <button
        className="p-back"
        title={job && view !== 'home' ? `Back to ${job.folder}` : 'Back to Files'}
        onClick={() => {
          setFeature('files');
          if (job && view !== 'home') navigate(job.folder);
        }}
      >
        <Icon name="back" size={14} />
        <KindIcon kind="folder" size={16} />
        <span>{job && view !== 'home' ? baseName(job.folder) : 'Files'}</span>
      </button>
      <div className="p-crumbs">
        <span className="p-org-title">
          <span className="org-badge photos">
            <Icon name="photo" size={12} />
          </span>
          <span className="hide-sm">Photos organizer</span>
        </span>
        {job && view !== 'home' && isActive(job) && <span className="spinner xs" />}
      </div>
      {jobId && view !== 'home' && (
        <div className="seg p-tabs" role="tablist">
          {tabs.map(([v, label, icon, n]) => (
            <button key={v} role="tab" aria-selected={view === v || (v === 'board' && (view === 'folder' || view === 'search'))} className={view === v || (v === 'board' && (view === 'folder' || view === 'search')) ? 'on' : ''} onClick={() => setView(v)} title={label}>
              <Icon name={icon} size={14} />
              <span className="hide-sm">{label}</span>
              {n != null && <span className="p-tab-n">{fmtCount(n)}</span>}
            </button>
          ))}
        </div>
      )}
      {jobId && view !== 'home' && <QuestionsButton ctx={{ organizer: 'photos', job: jobId }} />}
      <ClaudeButton />
    </header>
  );
}

// ------------------------------------------------------------------ home: choose a folder

function Home() {
  const roots = useStore((s) => s.roots);
  const jobs = useP((s) => s.jobs);
  const [suggest, setSuggest] = useState<PSuggest[] | null>(null);
  const [dir, setDir] = useState<string | null>(null);
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    papi.suggest().then((r) => setSuggest(r.folders), () => setSuggest([]));
  }, []);
  useEffect(() => {
    if (!dir && roots.length) setDir(roots[0].path);
  }, [dir, roots]);
  useEffect(() => {
    if (!dir) return;
    setEntries(null);
    setErr('');
    api.list(dir).then(
      (l) => setEntries(sortEntries(l.entries.filter((e) => e.type === 'dir' && !e.name.startsWith('#') && !e.name.startsWith('@') && !e.name.startsWith('.')), 'name', 1)),
      (e: Error) => setErr(e.message),
    );
  }, [dir]);

  const isRoot = !!dir && roots.some((r) => r.path === dir);
  const warn = dir ? warnFor(dir) : undefined;
  const go = async (p: string) => {
    setBusy(true);
    await analyse(p);
    setBusy(false);
  };
  const crumbs = useMemo(() => {
    if (!dir) return [];
    const share = shareOf(dir);
    const out = [share];
    let cur = share;
    for (const seg of dir.slice(share.length).split('/').filter(Boolean)) {
      cur += '/' + seg;
      out.push(cur);
    }
    return out;
  }, [dir]);

  return (
    <div className="p-home">
      <section className="p-hero">
        <div className="p-hero-art" aria-hidden="true">
          <span className="ph-card c1" />
          <span className="ph-card c2" />
          <span className="ph-card c3" />
          <span className="ph-tray" />
        </div>
        <div>
          <h1>Sort a folder of photos</h1>
          <p>
            Each photo is looked at once, filed into one of ten folders with two or three tags, and checked for copies. You see the plan
            first; nothing moves until you approve it.
          </p>
        </div>
      </section>

      {jobs.length > 0 && (
        <section className="p-home-sec">
          <h2>Analysed</h2>
          <div className="p-joblist">
            {jobs.slice(0, 8).map((j) => (
              <button key={j.id} className="p-jobcard" onClick={() => openJob(j.id)} title={j.folder}>
                <KindIcon kind="folder" size={22} />
                <span className="p-jobcard-body">
                  <strong>{baseName(j.folder)}</strong>
                  <span className="mono">{shortPath(parentOf(j.folder), 2)}</span>
                </span>
                <span className={'p-jobstate st-' + j.status}>
                  {ACTIVE.has(j.status) ? <span className="spinner xs" /> : null}
                  {j.status === 'done' ? plural(j.counts.photos ?? 0, 'photo') : j.status}
                </span>
              </button>
            ))}
          </div>
        </section>
      )}

      <div className="p-home-grid">
        <section className="p-home-sec">
          <h2>Folders with the most photos</h2>
          <p className="p-sub">From the search index. Private folders are left out.</p>
          <div className="p-suggest">
            {suggest == null && (
              <div className="column-note">
                <span className="spinner" />
              </div>
            )}
            {suggest?.length === 0 && <div className="side-note">No suggestions yet. The index may still be building.</div>}
            {suggest?.map((s) => (
              <button key={s.path} className="p-suggest-item" onClick={() => setDir(s.path)} title={s.path}>
                <KindIcon kind="folder" size={18} />
                <span className="p-suggest-body">
                  <strong>{baseName(s.path)}</strong>
                  <span className="mono">{shortPath(parentOf(s.path), 3)}</span>
                </span>
                <span className="p-suggest-n mono">
                  {fmtCount(s.photos)} <small>{fmtBytes(s.bytes)}</small>
                </span>
              </button>
            ))}
          </div>
        </section>

        <section className="p-home-sec p-browse">
          <h2>Browse</h2>
          <div className="picker-roots seg sm">
            {roots.map((r) => (
              <button key={r.path} className={dir && shareOf(dir) === r.path ? 'on' : ''} onClick={() => setDir(r.path)}>
                {r.name}
              </button>
            ))}
          </div>
          <div className="picker-crumbs">
            {crumbs.map((p, i) => (
              <span key={p}>
                {i > 0 && <Icon name="chevron" size={10} />}
                <button onClick={() => setDir(p)}>{baseName(p)}</button>
              </span>
            ))}
          </div>
          <div className="picker-list p-browse-list">
            {err && <div className="column-note is-error">{err}</div>}
            {!entries && !err && (
              <div className="column-note">
                <span className="spinner" />
              </div>
            )}
            {entries?.length === 0 && <div className="column-note">No sub-folders</div>}
            {entries?.map((f) => (
              <button key={f.path} className="picker-item" onClick={() => setDir(f.path)}>
                <KindIcon kind="folder" size={16} />
                <span>{f.name}</span>
                {f.fileCount != null && <span className="mono p-browse-n">{fmtCount(f.fileCount)}</span>}
                <Icon name="chevron" size={11} />
              </button>
            ))}
          </div>
          {warn && (
            <div className="sheet-warn p-warn">
              <Icon name="alert" size={13} /> This is inside <span className="mono">{warn}</span>, which is private. Its photos are left out of
              suggestions; check this is the folder you meant.
            </div>
          )}
          <div className="p-browse-foot">
            <span className="mono" title={dir ?? ''}>
              {dir ? shortPath(dir, 3) : ''}
            </span>
            <button className="btn primary" disabled={!dir || isRoot || busy} onClick={() => dir && void go(dir)} title={isRoot ? 'Pick a folder inside the share' : undefined}>
              <Icon name="sparkle" size={14} /> Analyse this folder
            </button>
          </div>
        </section>
      </div>
      {jobs.length === 0 && suggest?.length === 0 && (
        <Empty icon="photo" title="Pick a folder to begin">
          Browse to a folder of photos and press Analyse.
        </Empty>
      )}
    </div>
  );
}

export function SearchDockToggle() {
  return (
    <button className="icon-btn" title="Search photos (/)" onClick={() => setSearch('', 'auto')}>
      <Icon name="search" />
    </button>
  );
}
