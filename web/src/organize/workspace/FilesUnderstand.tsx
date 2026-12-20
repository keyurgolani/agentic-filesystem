// Understand for files (WP-F1, PRODUCT.md §6.1, mockup 10): what each part of the folder is, why, and how the proposal
// treats it. A mix bar of what the folder holds; one row per part (kind and a one-line why, the treatment as a label
// you can click to change: the correction is a rule for that path); a backup copy asks its question right on its row.
// The rail says how it was decided (markers, a sample of files, a local model, what was never opened), offers the
// rebuildable caches (off by default, with their size) and says whether another app owns anything here.
import { useEffect, useState } from 'react';
import { AnimatePresence, m } from 'motion/react';
import { Icon } from '../../icons';
import { Button, Pill, Switch } from '../../ui';
import { snappy, fade, useReduced } from '../../motion';
import { openMenu } from '../../menu';
import { toast } from '../../store';
import type { StageFrameProps } from '../../shell/registry';
import { go, type Organization } from '../../shell/v2store';
import { fmtBytes, plural, useShared } from './api';
import { HeadSlot } from './slots';
import { InlineQuestion, questionFor, useOrgQuestions } from './Inline';
import { UnderstandFrame } from './Understand';
import { ClaudeWork, Learned } from './ClaudeWork';
import { RulesCard } from './Explain';
import { CHOICES, KIND_ICON, MIX_COLOR, TREAT_ICON, correctPart, editProposal, propUrl, runOf, type FProposal, type URow, type Understanding } from './files';
import './files.css';

interface URes {
  run: { id: number; folder: string; status: string; seconds: number | null };
  understanding: Understanding | null;
}

export function FilesUnderstandFrame(props: StageFrameProps) {
  const { org } = props;
  const run = runOf(org);
  const { data } = useShared<URes>(run ? `/api/organize/understanding?run=${run}` : null, org.state === 'understanding' ? 2500 : 0);
  if (!run || !data?.understanding || org.state === 'understanding' || org.state === 'created') return <UnderstandFrame {...props} />;
  return <Parts org={org} u={data.understanding} seconds={data.run.seconds} run={run} />;
}

function Parts({ org, u, seconds, run }: { org: Organization; u: Understanding; seconds: number | null; run: number }) {
  const reduced = useReduced();
  const { data: qs } = useOrgQuestions(org);
  const { data: pd } = useShared<{ proposal: FProposal }>(['ready', 'stale', 'clarifying'].includes(org.state) ? propUrl(run) : null);
  const name = org.scope.folders[0].split('/').pop();
  const next = org.state === 'clarifying' ? `Continue to ${plural(org.questions_open, 'question')}` : 'Continue to the proposal';
  const owned = u.rows.filter((r) => r.kind === 'owned' || r.kind === 'repository');
  return (
    <div className="ws-split">
      <HeadSlot>
        <Pill tone="ok" icon="check">
          Understood{seconds ? ` in ${seconds < 90 ? `${Math.max(1, Math.round(seconds))} s` : `${Math.round(seconds / 60)} min`}` : ''}
        </Pill>
        {['clarifying', 'ready', 'stale', 'proposing'].includes(org.state) && (
          <Button variant="primary" iconRight="arrowRight" onClick={() => go({ view: 'org', id: org.id, stage: org.state === 'clarifying' ? 'clarify' : 'propose' }, { replace: true })}>
            {next}
          </Button>
        )}
      </HeadSlot>
      <div className="ws-main" role="region" aria-label="What is in the folder" tabIndex={0}>
        <div className="ws-intro">
          <h2>What’s in {name}</h2>
          <p>
            I looked at every folder’s structure{u.how.sampled ? ` and read a sample of ${Math.min(120, u.how.sampled)} files` : ''}. Here’s how I’d treat each part.
          </p>
        </div>
        {u.mix.length > 0 && (
          <div className="ws-mix" aria-label="What the folder holds, by size">
            <div className="bar" aria-hidden="true">
              {u.mix.map((x) => (
                <i key={x.key} style={{ width: `${Math.max(1, x.pct)}%`, background: MIX_COLOR[x.key] ?? 'var(--k-other)' }} />
              ))}
            </div>
            <ul>
              {u.mix.map((x) => (
                <li key={x.key}>
                  <span className="ui-dot" style={{ background: MIX_COLOR[x.key] ?? 'var(--k-other)' }} aria-hidden="true" />
                  {x.label} {x.pct}%
                </li>
              ))}
            </ul>
          </div>
        )}
        <ul className="ws-urows" aria-label="The parts of the folder">
          <AnimatePresence initial={false}>
            {u.rows.map((r, i) => (
              <m.li
                key={r.path + (r.dir ? '' : '#files')}
                initial={reduced ? { opacity: 0 } : { opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                transition={reduced ? fade : { ...snappy, delay: Math.min(i, 8) * 0.02 }}
              >
                <Row org={org} r={r} q={r.treatment === 'ask' ? questionFor(qs, { path: r.path }) : null} />
              </m.li>
            ))}
          </AnimatePresence>
        </ul>
      </div>
      <aside className="ws-rail" aria-label="How I decided">
        <ClaudeWork org={org} />
        <Learned org={org} />
        <RulesCard org={org} />
        <div className="ws-rail-h big">
          <h3>How I decided</h3>
        </div>
        <ul className="ws-how">
          <li>
            <span className="ic"><Icon name="box" size={14} /></span>
            <span><b>Markers.</b> package.json, .git, Cargo.toml, album and season folders, app libraries, backup repositories{u.how.markers ? ` (${u.how.markers} found)` : ''}.</span>
          </li>
          <li>
            <span className="ic"><Icon name="doc" size={14} /></span>
            <span><b>A sample.</b> Names and the first page of {u.how.sampled ? `${Math.min(120, u.how.sampled)}` : 'a few'} files, with the built-in readers.</span>
          </li>
          <li>
            <span className="ic"><Icon name="cpu" size={14} /></span>
            <span>
              <b>A local model.</b>{' '}
              {u.how.model ? <>{u.how.model} wrote the one-line summaries it was unsure about. Nothing left this machine.</> : u.llm.waiting ? <>Not this time: {u.llm.waiting}, so the rules wrote every line.</> : <>Not needed: the rules were sure.</>}
            </span>
          </li>
          <li>
            <span className="ic"><Icon name="lock" size={14} /></span>
            <span><b>Not opened:</b> {u.how.not_opened ? `${plural(u.how.not_opened, 'file')} that look${u.how.not_opened === 1 ? 's' : ''} like secrets (keys, a password export).` : 'nothing here looked like a secret.'}</span>
          </li>
        </ul>
        {u.caches.count > 0 && <Caches org={org} u={u} on={!!pd?.proposal.caches.on} />}
        <div className="ws-card-note">
          <div className="h">
            <Icon name="shieldCheck" size={14} /> {owned.length ? 'Left alone: other apps’ folders and repositories' : 'Nothing here belongs to another app'}
          </div>
          <p>
            {owned.length
              ? `${owned.map((r) => r.name).slice(0, 3).join(', ')}${owned.length > 3 ? ` and ${owned.length - 3} more` : ''}: never moved and never looked inside.`
              : `No Plex, *arr, Immich or Syncthing folders inside ${name}.`}
          </p>
        </div>
        <div className="ws-card-note muted">
          <p>
            <b>Something wrong?</b> Click a row’s label to change how I treat it, for example “this is not a project”. I’ll remember it for this folder.
          </p>
        </div>
      </aside>
    </div>
  );
}

function Row({ org, r, q }: { org: Organization; r: URow; q: ReturnType<typeof questionFor> }) {
  const [ic, hue] = KIND_ICON[r.kind] ?? ['folder', 'var(--k-folder)'];
  const fixed = r.kind === 'owned' || r.kind === 'repository';
  const menu = (e: React.MouseEvent<HTMLButtonElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const at = { x: Math.max(8, rect.right - 280), y: rect.bottom + 4 };
    const set = async (treatment: string, label: string) => {
      const res = await correctPart(org, r.path, { treatment });
      if (res) toast(`“${r.name}”: ${label.toLowerCase()}`, { tone: 'ok', detail: 'I’ll remember it for this folder. The proposal follows.' });
    };
    if (!r.dir) {
      openMenu(at, [[
        { label: 'Sort them into folders', icon: 'folders', checked: r.treatment === 'sort', run: () => void set('sort', 'Sorted into folders') },
        { label: 'Leave them where they are', hint: 'duplicates, versions and junk among them still count', icon: 'pin', checked: r.treatment !== 'sort', run: () => void set('tidy', 'Left where they are') },
      ], [r.source === 'you' && { label: 'Forget my choice', icon: 'undo', run: () => void correctPart(org, r.path, { forget: true }) }]], 'Loose files');
      return;
    }
    openMenu(at, [
      CHOICES.map((c) => ({ label: c.label, hint: c.hint, icon: TREAT_ICON[c.value], checked: r.treatment === c.value || (c.value === 'keep' && r.treatment === 'ask'), run: () => void set(c.value, c.label) })),
      [r.source === 'you' && { label: 'Forget my correction', hint: `back to “${r.kind_label}”`, icon: 'undo', run: () => void correctPart(org, r.path, { forget: true }) }],
    ], `How to treat ${r.name}`);
  };
  return (
    <div className={'ws-urow' + (r.treatment === 'ask' ? ' ask' : '')}>
      <span className="ui-fic ws-ukind" style={{ ['--kc' as string]: hue }} aria-hidden="true">
        <Icon name={ic} />
      </span>
      <div className="nm">
        <b className="ui-ell">{r.dir || r.kind !== 'loose' ? r.name : `${r.files.toLocaleString()} loose files`}</b>
        <span className="ui-muted ui-num">
          {fmtBytes(r.bytes)}
          {r.dir && r.files ? ` · ${plural(r.files, r.kind === 'photos' ? 'photo' : 'file')}` : ''}
        </span>
      </div>
      <div className="why">
        <b>{r.kind_label}.</b> {r.why}
        {r.source === 'model' && <span className="ws-by" title="Written by the local model"> · local model</span>}
        {r.source === 'you' && <span className="ws-by you"> · your correction</span>}
        {q && <InlineQuestion org={org} q={q} compact />}
      </div>
      {fixed ? (
        <span className={'ws-treat fixed'} title="Another app's folder or a backup repository: never moved, never opened">
          <Icon name="shield" size={12} /> {r.treatment_label}
        </span>
      ) : (
        <button type="button" className={'ws-treat ' + r.treatment} onClick={menu} aria-haspopup="menu" aria-label={`${r.treatment_label}: change how ${r.name} is treated`}>
          <Icon name={TREAT_ICON[r.treatment] ?? 'folder'} size={12} /> {r.treatment_label}
        </button>
      )}
    </div>
  );
}

function Caches({ org, u, on }: { org: Organization; u: Understanding; on: boolean }) {
  const [v, setV] = useState(on);
  useEffect(() => setV(on), [on]);
  const first = u.rows.find((r) => r.caches?.length);
  return (
    <section className="ws-card-note ws-caches" aria-label="Rebuildable caches">
      <div className="h">
        <Icon name="refresh" size={14} /> <b style={{ flex: 1 }}>Rebuildable caches</b>
        <Switch
          checked={v}
          aria-label="Include the rebuildable caches in the proposal"
          onChange={(x: boolean) => {
            setV(x);
            void editProposal(org, { key: 'offer:caches', value: x ? true : null }, 'Couldn’t change the caches offer');
          }}
        />
      </div>
      <p>
        {first ? (
          <>
            {first.name}’s <code>{first.caches![0].path.split('/').pop()}</code>
            {u.caches.count > 1 ? ` and ${plural(u.caches.count - 1, 'other cache')}` : ''} ({fmtBytes(u.caches.bytes)}) come back on their own or from a lockfile when they’re needed.{' '}
          </>
        ) : null}
        Off by default; turn on to include {u.caches.count === 1 ? 'it' : 'them'} in the proposal.
      </p>
    </section>
  );
}
