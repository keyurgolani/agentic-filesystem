// Home and first run (WP-H1, mockups 01 and 02). First run: Claude introduces itself, the setup checklist and
// "Where should we start?" from a quick scan; each suggestion starts an organization. Afterwards: Continue (the
// organizations in progress), Worth a look (the nightly sweep's notes), Recent changes with Undo, Places with space
// by kind, and what is protected. Every status comes from the server.
import { useEffect, useState, type ReactNode } from 'react';
import { Icon } from '../icons';
import { Button, Card, ChangeTag, Chip, ClaudeAvatar, ClaudeTag, CountBadge, EmptyState, Kbd, Legend, Meter, MOD, Pill, ProgressBar, Status, Treemap } from '../ui';
import { api, thumbUrl } from '../api';
import { toast, undoPlan, useStore } from '../store';
import { fmtBytes, placePath, plural, tidyPaths, timeAgo } from '../util';
import { TopBar } from './TopBar';
import { lensIcon } from './Sidebar';
import { STAGES } from './OrgView';
import { browse, go, organize, orgAction, refreshSoon, setV2, useV2, type Organization } from './v2store';

interface HomeData {
  first_run: boolean;
  checklist: {
    places: { done: boolean; count: number; writable: string[]; read_only: string[] };
    apps: { done: boolean; apps: { kind: string; title: string }[]; more: number; folders: number };
    photos: { done: boolean; entry_id?: string; title?: string; size?: number; licence?: string; state: string; install_id?: number | null };
    naming: { done: boolean; integration_id?: string; state: string; title?: string };
  };
  suggestions: { folder: string; lens: 'files' | 'photos'; title: string; why: string; chips: { icon: string; text: string }[]; stats: { files: number; images: number } }[];
  worth_a_look: { id: number; path: string; title: string; body: string; author: string; at: number }[];
  places: { path: string; name: string; used: number | null; total: number | null; writable: boolean; by_kind: Record<string, number> | null }[];
  protection: { folders: number; apps: number; names: string[] };
  stats_ready: boolean;
}

const KIND_COLORS: Record<string, string> = { video: 'var(--kind-video)', photos: 'var(--kind-image)', code: 'var(--kind-code)', docs: 'var(--kind-doc)', audio: 'var(--kind-audio)', archives: 'var(--kind-archive)', other: 'var(--kind-other)' };
const KIND_WORD: Record<string, string> = { video: 'Video', photos: 'Photos', code: 'Code', docs: 'Docs', audio: 'Audio', archives: 'Archives', other: 'Other' };
const APP_ICON: Record<string, string> = { plex: 'tv', jellyfin: 'tv', emby: 'tv', radarr: 'film', sonarr: 'tv', lidarr: 'music', qbittorrent: 'updown', transmission: 'updown', deluge: 'updown', immich: 'image', syncthing: 'sync', paperless: 'doc', audiobookshelf: 'book' };
const dismissedKey = 'afs.v2.worth.dismissed';

function greeting() {
  const h = new Date().getHours();
  return h < 5 ? 'Good evening' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
}

export function Home() {
  const favorites = useStore((s) => s.favorites);
  const [data, setData] = useState<HomeData | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    const q = favorites.map((f) => 'fav=' + encodeURIComponent(f)).join('&');
    fetch('/api/v1/home?wait=2500' + (q ? '&' + q : ''))
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: HomeData) => {
        if (!live) return;
        setData(d);
        setErr(null);
        if (!d.stats_ready) setTimeout(() => live && setTick((t) => t + 1), 3000);
      })
      .catch((e) => live && setErr(String(e.message || e)));
    const t = setInterval(() => setTick((x) => x + 1), 60_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [favorites, tick]);
  return (
    <>
      <TopBar title={<span className="v2-date">{DAY.format(new Date())}</span>} right={<RunningLink />} />
      <div className="v2-scroll" id="v2-main-content" tabIndex={-1}>
        {err && !data && (
          <div style={{ padding: 24 }}>
            <Pill tone="danger">Couldn’t load Home: {err}</Pill>
          </div>
        )}
        {!data && !err && <HomeSkeleton />}
        {data && (data.first_run ? <FirstRun d={data} onDone={() => setTick((t) => t + 1)} /> : <HomeBody d={data} />)}
      </div>
    </>
  );
}

/** "1 running" in the top bar: opens Activity. */
function RunningLink() {
  const running = useV2((s) => s.activity?.summary.running ?? 0);
  if (!running) return null;
  return (
    <button type="button" className="v2-running" onClick={() => go({ view: 'activity' })}>
      <Icon name="activity" size={16} />
      <span className="ui-num">{running} running</span>
    </button>
  );
}

function HomeSkeleton() {
  return (
    <div className="v2-home">
      <div className="v2-home-main">
        <div className="ui-skel" style={{ height: 36, width: 320 }} />
        <div className="ui-skel" style={{ height: 44 }} />
        <div className="ui-skel" style={{ height: 180 }} />
      </div>
      <div className="v2-home-side">
        <div className="ui-skel" style={{ height: 220 }} />
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ first run (mockup 01)

function FirstRun({ d, onDone }: { d: HomeData; onDone: () => void }) {
  const c = d.checklist;
  const items = [c.places.done, c.apps.done, c.photos.done, c.naming.done];
  const doneN = items.filter(Boolean).length;
  const [busy, setBusy] = useState<string | null>(null);
  const install = async () => {
    if (!c.photos.entry_id) return;
    setBusy('photos');
    const r = await fetch('/api/v1/tools/installs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ entry_id: c.photos.entry_id, decision: 'approved' }) });
    const j = await r.json().catch(() => ({}));
    setBusy(null);
    if (!r.ok) return toast('Couldn’t start the install', { tone: 'warn', detail: j.error });
    toast(j.started ? `Installing ${c.photos.title}` : `Approved ${c.photos.title}`, { tone: 'ok', detail: j.started ? 'Activity shows the progress.' : 'It installs when the installer runs (Settings → AI & Tools).' });
    refreshSoon();
    onDone();
  };
  const useOllama = async () => {
    if (!c.naming.integration_id) return;
    setBusy('naming');
    const r = await fetch(`/api/v1/integrations/${c.naming.integration_id}/enable`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    setBusy(null);
    if (!r.ok) return toast('Couldn’t turn it on', { tone: 'warn' });
    toast('Names and summaries use Ollama now', { tone: 'ok' });
    onDone();
  };
  const lookAround = async () => {
    await fetch('/api/v1/welcome', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    onDone();
  };
  return (
    <div className="v2-first">
      <header className="v2-first-head">
        <ClaudeAvatar size="lg" />
        <div>
          <h1>Hi, I’m Claude. Let’s get your files in order.</h1>
          <p>I’ve had a look around this machine. I only <b>read</b> until you approve a plan, and every change I make can be undone. Two quick things to set up, then pick where to start.</p>
        </div>
      </header>
      <div className="v2-first-grid">
        <section aria-labelledby="setup-h">
          <h2 className="v2-h3" id="setup-h">
            Getting set up <Pill tone="run" icon={null}>{doneN} of 4 done</Pill>
          </h2>
          <ol className="v2-check">
            <CheckItem n={1} done title="Places" action={<Button size="sm" onClick={() => go({ view: 'settings', section: 'places' })}>Review</Button>}>
              I can see <b>{c.places.count} place{c.places.count === 1 ? '' : 's'}</b>.{' '}
              {c.places.writable.length ? `${c.places.writable.join(', ')} can be changed` : 'None can be changed yet'}
              {c.places.read_only.length ? `; ${c.places.read_only.join(', ')} ${c.places.read_only.length === 1 ? 'is' : 'are'} read-only for now.` : '.'}
            </CheckItem>
            <CheckItem n={2} done title="Other apps’ folders stay theirs" action={<Button size="sm" variant="ghost" onClick={() => go({ view: 'settings', section: 'connections' })}>Details</Button>}>
              {c.apps.apps.length ? `${c.apps.apps.length + c.apps.more} app${c.apps.apps.length + c.apps.more === 1 ? '' : 's'} manage folders here.` : 'No other apps found yet.'} I’ll never move or tidy what they own.
              {c.apps.apps.length > 0 && (
                <span className="v2-chips">
                  {c.apps.apps.map((a) => (
                    <Chip key={a.kind} outline icon={APP_ICON[a.kind] ?? 'box'}>
                      {a.title}
                    </Chip>
                  ))}
                </span>
              )}
            </CheckItem>
            <CheckItem
              n={3}
              done={c.photos.done}
              active={!c.photos.done}
              title="Understand photos"
              action={
                c.photos.state === 'missing' ? (
                  <Button size="sm" variant="primary" icon="download" busy={busy === 'photos'} onClick={() => void install()}>
                    Install
                  </Button>
                ) : c.photos.state === 'approved' ? (
                  <Button size="sm" variant="primary" icon="download" onClick={() => go({ view: 'settings', section: 'ai' })}>
                    Install now
                  </Button>
                ) : c.photos.state === 'installing' ? (
                  <Pill tone="run" icon="spin">
                    Installing
                  </Pill>
                ) : c.photos.state === 'failed' ? (
                  <Button size="sm" onClick={() => go({ view: 'settings', section: 'ai' })}>
                    Retry
                  </Button>
                ) : null
              }
            >
              Recognise what’s in a photo, find trips and occasions, spot near-duplicates. Runs on this machine; nothing leaves.
              {c.photos.size ? (
                <span className="v2-meta">
                  <Icon name="download" size={12} /> {fmtBytes(c.photos.size)}, verified download{c.photos.licence ? ` · ${c.photos.licence.split(/[ (;]/)[0]}` : ''}
                </span>
              ) : null}
            </CheckItem>
            <CheckItem
              n={4}
              done={c.naming.done}
              title="Naming and summaries"
              action={
                c.naming.state !== 'missing' && !c.naming.done ? (
                  <span style={{ display: 'flex', gap: 6 }}>
                    <Button size="sm" busy={busy === 'naming'} onClick={() => void useOllama()}>
                      Use it
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => void lookAround()}>
                      Not now
                    </Button>
                  </span>
                ) : null
              }
            >
              {c.naming.state === 'missing'
                ? 'I didn’t find a local model server (Ollama). Names and summaries fall back to rules until you connect one in Settings → Connections.'
                : `I found ${c.naming.title}. I’d use it to name events and summarize documents, locally.`}
            </CheckItem>
          </ol>
        </section>
        <section aria-labelledby="start-h">
          <h2 className="v2-h3" id="start-h">
            Where should we start?
          </h2>
          <div className="v2-start">
            {!d.stats_ready && <div className="ui-skel" style={{ height: 120 }} />}
            {d.suggestions.map((s) => (
              <Card key={s.folder} pad className="v2-start-card">
                <span className="v2-start-ic" style={{ ['--kc' as string]: s.lens === 'photos' ? 'var(--k-image)' : 'var(--k-folder)' }} aria-hidden="true">
                  <Icon name={s.lens === 'photos' ? 'image' : 'inbox'} size={26} />
                </span>
                <div className="grow">
                  <h3>{s.title}</h3>
                  <p>{s.why}</p>
                  <span className="v2-chips">
                    {s.chips.map((ch) => (
                      <Chip key={ch.text} icon={ch.icon}>
                        {ch.text}
                      </Chip>
                    ))}
                  </span>
                </div>
                <Button variant={s === d.suggestions[0] ? 'primary' : 'secondary'} onClick={() => void organize([s.folder], s.lens)}>
                  Start
                </Button>
              </Card>
            ))}
            <Card pad className="v2-start-card">
              <span className="v2-start-ic" style={{ ['--kc' as string]: 'var(--accent)' }} aria-hidden="true">
                <Icon name="folder" size={26} />
              </span>
              <div className="grow">
                <h3>Just look around</h3>
                <p>
                  Browse, search and preview everything. Right-click any folder and choose <b>Organize…</b> when you’re ready.
                </p>
              </div>
              <Button variant="ghost" onClick={() => void lookAround().then(() => d.places[0] && browse(d.places[0].path))}>
                Browse
              </Button>
            </Card>
          </div>
        </section>
      </div>
      <ul className="v2-promises">
        <li>
          <Icon name="eye" />
          <span>
            <b>I read, you decide.</b> Nothing on your disks changes until you approve a plan.
          </span>
        </li>
        <li>
          <Icon name="undo" />
          <span>
            <b>Everything is undoable.</b> Moves and renames only; deletions go to a Recycle Bin you empty.
          </span>
        </li>
        <li>
          <Icon name="shieldCheck" />
          <span>
            <b>Other apps stay safe.</b> Seeding torrents and app libraries are never touched.
          </span>
        </li>
      </ul>
      <p className="v2-first-foot">
        <Icon name="comment" size={14} /> Ask me anything with <Kbd>{MOD}J</Kbd>. I won’t pop up on my own: when I’ve done something, you’ll get a small note at the bottom with <b>Undo</b>.
      </p>
    </div>
  );
}

function CheckItem({ n, done, active, title, action, children }: { n: number; done: boolean; active?: boolean; title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <li className={'v2-check-item' + (active ? ' active' : '')}>
      <span className={'v2-check-n' + (done ? ' done' : '')} aria-hidden="true">
        {done ? <Icon name="check" size={14} strokeWidth={2.4} /> : n}
      </span>
      <div className="grow">
        <h3>
          {title}
          {done && <span className="ui-sr"> (done)</span>}
        </h3>
        <div className="v2-check-body">{children}</div>
      </div>
      {action}
    </li>
  );
}

// ------------------------------------------------------------------ home (Lagoon 2, mockup 01)

function summaryLine(orgs: Organization[], running: number) {
  const needs = orgs.filter((o) => o.status.needs_you);
  const reading = orgs.find((o) => o.status.running && o.state === 'understanding');
  const a = needs.length ? `${needs.length === 1 ? 'One organization needs' : `${needs.length === 2 ? 'Two' : needs.length} organizations need`} you.` : 'Nothing needs you.';
  const b = reading ? ` ${reading.title} is still being read.` : '';
  const c = running && !reading ? ` ${running === 1 ? 'One thing is' : `${running} things are`} running.` : ' Nothing on your disks is changing right now.';
  return a + b + c;
}

const DAY = new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'long' });

/** The first photos of a folder, for a card's cover mosaic. */
function useCover(folder: string | undefined, on: boolean) {
  const [thumbs, setThumbs] = useState<string[]>([]);
  useEffect(() => {
    if (!folder || !on) return;
    let live = true;
    // The folder's own photos, else those of its first subfolders (a phone dump keeps them in DCIM/100APPLE).
    const look = async (p: string, depth: number): Promise<string[]> => {
      const l = await api.list(p);
      const imgs = l.entries.filter((e) => e.type === 'file' && e.kind === 'image').slice(0, 5).map((e) => thumbUrl(e.path, e.mtime));
      if (imgs.length >= 3 || depth >= 2) return imgs;
      for (const d of l.entries.filter((e) => e.type === 'dir').slice(0, 3)) {
        const more = await look(d.path, depth + 1).catch(() => []);
        if (more.length >= 3) return more;
      }
      return imgs;
    };
    look(folder, 0).then(
      (t) => live && setThumbs(t),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [folder, on]);
  return thumbs;
}

function StageBar({ o }: { o: Organization }) {
  const idx = STAGES.indexOf(o.stage);
  const done = ['done', 'done_with_skips'].includes(o.state);
  return (
    <span className="v2-stagebar" role="img" aria-label={`Stage ${idx + 1} of 6: ${o.stage}`}>
      {STAGES.map((st, i) => (
        <i key={st} className={i < idx || done ? 'done' : i === idx ? 'cur' : ''} />
      ))}
    </span>
  );
}

const cap = (w: string) => w[0].toUpperCase() + w.slice(1);

/** The next step's button: what it does and how many ("Answer 4 questions", "Review"). */
function NextStep({ o, size = 'md' }: { o: Organization; size?: 'sm' | 'md' }) {
  if (o.state === 'clarifying') {
    const n = o.questions_open || o.status.questions || 0;
    return (
      <Button size={size} variant="primary" iconRight="arrowRight" onClick={() => go({ view: 'org', id: o.id, stage: 'clarify' })}>
        {n ? `Answer ${plural(n, 'question')}` : 'Answer'}
      </Button>
    );
  }
  if (o.state === 'ready') return <Button size={size} onClick={() => go({ view: 'org', id: o.id })}>Review</Button>;
  if (o.state === 'stale')
    return (
      <Button size={size} icon="refresh" onClick={() => void orgAction(o.id, 'look-again')}>
        Look again
      </Button>
    );
  return <Button size={size} onClick={() => go({ view: 'org', id: o.id })}>Open</Button>;
}

/** The counts of the latest proposal as change tags (+ new folders, → moved, ✎ renamed, 🗑 to the Recycle Bin). */
function ChangeChips({ o }: { o: Organization }) {
  const c = o.revisions[o.revisions.length - 1]?.counts as Record<string, number> | null | undefined;
  if (!c) return null;
  const folders = c.folders ?? c.created ?? c.mkdir ?? 0;
  const moved = c.moves ?? c.moved ?? 0;
  const renamed = c.renames ?? c.renamed ?? 0;
  const recycled = c.recycle ?? c.recycled ?? 0;
  return (
    <span className="v2-chips">
      {!!folders && <ChangeTag kind="added" count={folders}>{''}</ChangeTag>}
      {!!moved && <ChangeTag kind="moved" count={moved}>{''}</ChangeTag>}
      {!!renamed && <ChangeTag kind="renamed" count={renamed}>{''}</ChangeTag>}
      {!!recycled && <ChangeTag kind="recycled" count={recycled}>{''}</ChangeTag>}
    </span>
  );
}

function orgMeta(o: Organization) {
  const items = o.sections.reduce((a, s) => a + (s.pending || 0), 0);
  const bits = [items ? plural(items, o.lenses[0] === 'photos' ? 'photo' : 'item') : '', `started ${timeAgo(o.created_at)}`].filter(Boolean);
  return bits.join(' · ');
}

function heroText(o: Organization) {
  if (o.status.since) return `Not responding since ${new Date(o.status.since).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}. Look again to restart it.`;
  const n = o.questions_open || o.status.questions || 0;
  if (o.state === 'clarifying') return `${n === 1 ? 'One quick question' : `${n} quick questions`} before the proposal. Each answer reshapes it on the spot; skip any and Claude assumes the usual.`;
  if (o.state === 'ready') return 'The proposal is ready. Review it, change what you like, then approve: nothing changes before that.';
  if (o.state === 'stale') return 'Files changed since this proposal was made. Look again for a fresh one; your answers stay.';
  return o.detail && o.detail !== 'Starting' ? o.detail : o.status.text;
}

/** The one large "Needs you" card: a cover mosaic, the title, Claude asks, the stage, and the next step. */
function HeroCard({ o }: { o: Organization }) {
  const photos = o.lenses.includes('photos');
  const cover = useCover(o.scope.folders[0], photos);
  const idx = STAGES.indexOf(o.stage);
  return (
    <Card className="v2-home-hero" raised>
      <div className={'cover' + (cover.length ? '' : ' plain')} aria-hidden="true">
        {cover.length ? cover.map((t, i) => <img key={t} src={t} alt="" className={'c' + i} loading="lazy" />) : <Icon name={lensIcon(o)} size={44} weight="duotone" />}
      </div>
      <div className="body">
        <div className="t">
          <h3 className="ui-ell">{o.title}</h3>
          {o.state === 'clarifying' && <ClaudeTag>Claude asks</ClaudeTag>}
        </div>
        <p className="meta ui-num">{orgMeta(o)}</p>
        <StageBar o={o} />
        <p className="stage">
          {cap(o.stage)} · step {idx + 1} of 6
        </p>
        <p className="tx">{heroText(o)}</p>
        <div className="foot">
          <NextStep o={o} />
          <span className="sp" />
          {o.state === 'clarifying' && <span className="ui-muted">about a minute</span>}
        </div>
      </div>
    </Card>
  );
}

/** A compact "Needs you" card: icon tile, title with its status, the proposal's change tags, one action. */
function NeedCard({ o }: { o: Organization }) {
  return (
    <Card className="v2-need">
      <span className="tile" aria-hidden="true">
        <Icon name={lensIcon(o)} size={20} />
      </span>
      <div className="grow">
        <div className="t">
          <b className="ui-ell">{o.title}</b>
          <Status tone={o.state === 'clarifying' ? 'claude' : o.status.since ? 'warn' : 'ok'}>{o.status.text}</Status>
        </div>
        <p className="ui-muted ui-num">{orgMeta(o)}</p>
      </div>
      <ChangeChips o={o} />
      <NextStep o={o} size="sm" />
    </Card>
  );
}

function eta(s?: number | null) {
  if (s == null) return null;
  return s < 60 ? `about ${Math.max(5, Math.round(s / 5) * 5)} s left` : `about ${Math.round(s / 60)} min left`;
}

function HomeBody({ d }: { d: HomeData }) {
  const orgs = useV2((s) => s.orgs);
  const activity = useV2((s) => s.activity);
  const roots = useStore((s) => s.roots);
  const [dismissed, setDismissed] = useState<number[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(dismissedKey) || '[]');
    } catch {
      return [];
    }
  });
  const needs = orgs.filter((o) => o.status.needs_you).sort((a, b) => (b.state === 'clarifying' ? 1 : 0) - (a.state === 'clarifying' ? 1 : 0));
  const now = (activity?.now ?? []).slice(0, 4);
  const worth = d.worth_a_look.filter((w) => !dismissed.includes(w.id));
  const recent = (activity?.history ?? []).slice(0, 4);
  const dismiss = (id: number) => {
    const next = [...dismissed, id];
    setDismissed(next);
    try {
      localStorage.setItem(dismissedKey, JSON.stringify(next.slice(-200)));
    } catch {
      /* this session only */
    }
  };
  const used = d.places.reduce((a, p) => a + (p.used ?? 0), 0);
  const total = d.places.reduce((a, p) => a + (p.total ?? 0), 0);
  return (
    <div className="v2-home">
      <div className="v2-home-main">
        <header className="v2-home-head">
          <h1 className="v2-display">{greeting()}</h1>
          <p>{summaryLine(orgs, activity?.summary.running ?? 0)}</p>
        </header>

        {needs.length > 0 ? (
          <section aria-labelledby="needs-h" className="v2-sec">
            <h2 className="v2-h3" id="needs-h">
              Needs you <CountBadge n={needs.length} />
            </h2>
            <HeroCard o={needs[0]} />
            {needs.slice(1, 4).map((o) => (
              <NeedCard key={o.id} o={o} />
            ))}
          </section>
        ) : (
          <section aria-labelledby="start-h" className="v2-sec">
            <h2 className="v2-h3" id="start-h">
              Where to start
            </h2>
            {d.suggestions[0] ? (
              <Card pad className="v2-suggest">
                <span className="tile" aria-hidden="true">
                  <Icon name={d.suggestions[0].lens === 'photos' ? 'image' : 'folder'} size={22} weight="duotone" />
                </span>
                <div className="grow">
                  <b>{d.suggestions[0].title}</b>
                  <p className="ui-muted">{d.suggestions[0].why}</p>
                </div>
                <Button variant="primary" onClick={() => void organize([d.suggestions[0].folder], d.suggestions[0].lens)}>
                  Start
                </Button>
              </Card>
            ) : (
              <Card pad>
                <EmptyState icon="wand" title="Pick a folder to organize" compact action={<Button size="sm" onClick={() => setV2({ paletteOpen: true })}>Find a folder</Button>}>
                  Nothing changes until you approve.
                </EmptyState>
              </Card>
            )}
          </section>
        )}

        {now.length > 0 && (
          <section aria-labelledby="prog-h" className="v2-sec">
            <h2 className="v2-h3" id="prog-h">
              In progress
            </h2>
            <Card className="v2-prog">
              {now.map((n) => {
                const p = n.progress;
                const frac = p?.total ? (p.done ?? 0) / p.total : p?.percent != null ? p.percent / 100 : null;
                return (
                  <div key={n.id} className="v2-prog-row">
                    <div className="top">
                      <span className="ui-spin" aria-hidden="true" />
                      <b className="ui-ell">{n.title}</b>
                      {n.stage && <span className="ui-muted">· {n.kind === 'organization' ? n.stage : n.kind}</span>}
                      <span className="sp" />
                      {p?.total != null && (
                        <span className="ui-num">
                          {(p.done ?? 0).toLocaleString()} of {p.total.toLocaleString()}
                        </span>
                      )}
                      {n.organization_id && n.actions.includes('pause') && (
                        <Button size="xs" variant="ghost" icon="pause" onClick={() => void orgAction(n.organization_id!, 'pause')}>
                          Pause
                        </Button>
                      )}
                    </div>
                    <ProgressBar value={frac} flowing label={n.title} />
                    <div className="sub">
                      <span className="ui-ell">{n.status}</span>
                      <span className="sp" />
                      <span className="ui-num">{eta(p?.eta_s)}</span>
                    </div>
                  </div>
                );
              })}
            </Card>
          </section>
        )}

        {worth.length > 0 && (
          <section aria-labelledby="worth-h" className="v2-sec">
            <h2 className="v2-h3" id="worth-h">
              Worth a look <ClaudeTag>from Claude, overnight</ClaudeTag>
            </h2>
            <Card className="v2-list">
              {worth.slice(0, 5).map((w) => (
                <div key={w.id} className="v2-list-row">
                  <span className="tile" aria-hidden="true">
                    <Icon name="layers" size={17} />
                  </span>
                  <div className="grow">
                    <b className="ui-ell">{w.title}</b>
                    <p className="ui-muted ui-ell">{w.body || placePath(w.path)}</p>
                  </div>
                  <Button size="sm" onClick={() => void organize([w.path], 'files')}>
                    Review
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => dismiss(w.id)}>
                    Not now
                  </Button>
                </div>
              ))}
            </Card>
          </section>
        )}
      </div>

      <aside className="v2-home-side" aria-label="Places, space and recent changes">
        <Card pad>
          <h2 className="v2-card-h">
            Places
            <span className="ui-muted ui-num">{total ? `${fmtBytes(used)} used of ${fmtBytes(total)}` : ''}</span>
          </h2>
          {d.places.map((p) => (
            <PlaceRow key={p.path} p={p} />
          ))}
          <Legend items={[...['video', 'photos', 'code', 'docs'].map((k) => ({ color: KIND_COLORS[k], label: KIND_WORD[k] })), { color: 'var(--kind-other)', label: 'Other' }]} />
        </Card>
        <SpaceCard place={d.places.find((p) => p.writable) ?? d.places[0]} roots={roots.map((r) => r.path)} />
        <Card pad>
          <h2 className="v2-card-h">
            Recent changes
            <button className="v2-link accent" onClick={() => go({ view: 'activity' })}>
              All activity
            </button>
          </h2>
          {recent.length === 0 && <p className="ui-muted" style={{ margin: 0 }}>Nothing changed yet. Changes you approve show up here, each with Undo.</p>}
          {recent.map((e) => (
            <div key={e.id} className="v2-recent">
              <span className={'v2-dot ' + (e.tone === 'danger' || e.tone === 'warn' ? 'warn' : e.state === 'undone' ? '' : 'ok')} aria-hidden="true" />
              <div className="grow">
                <div className="ui-ell t" title={e.title}>
                  {tidyPaths(e.title)}
                </div>
                <div className="ui-muted ui-ell">{timeAgo(e.at)}</div>
              </div>
              {e.undoable && (
                <Button size="xs" variant="ghost" className="accent" disabled={!e.undo_online} onClick={() => e.plan_id && void undoPlan(e.plan_id, e.thread_id ?? null)}>
                  Undo
                </Button>
              )}
            </div>
          ))}
        </Card>

        <Card pad interactive className="v2-protect" onClick={() => go({ view: 'settings', section: 'connections' })} role="button" tabIndex={0} onKeyDown={(e) => e.key === 'Enter' && go({ view: 'settings', section: 'connections' })}>
          <Icon name="shieldCheck" size={18} />
          <div className="grow">
            <b>
              Protecting {plural(d.protection.folders, 'folder')} for {plural(d.protection.apps, 'app')}
            </b>
            <div className="ui-muted ui-ell">{d.protection.names.join(', ') || 'Other apps are detected automatically'}</div>
          </div>
          <Icon name="chevron" size={14} />
        </Card>
      </aside>
    </div>
  );
}

/** "What's taking space": the place's top-level folders as a treemap (hidden while their sizes are unknown). */
function SpaceCard({ place, roots }: { place?: HomeData['places'][number]; roots: string[] }) {
  const [entries, setEntries] = useState<{ name: string; path: string; size: number }[] | null>(null);
  useEffect(() => {
    if (!place || !roots.includes(place.path)) return;
    let live = true;
    api.list(place.path).then(
      (l) => live && setEntries(l.entries.map((e) => ({ name: e.name, path: e.path, size: (e.type === 'dir' ? e.totalSize : e.size) ?? 0 })).filter((e) => e.size > 0)),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [place?.path, roots]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!place || !entries || entries.length < 2) return null;
  const COLORS = ['var(--viz-1)', 'var(--viz-2)', 'var(--viz-3)', 'var(--viz-4)', 'var(--viz-5)', 'var(--viz-6)', 'var(--viz-7)'];
  const items = [...entries].sort((a, b) => b.size - a.size).slice(0, 10).map((e, i) => ({ key: e.path, label: e.name, value: e.size, sub: fmtBytes(e.size), color: COLORS[i % COLORS.length], onClick: () => browse(e.path) }));
  return (
    <Card pad className="v2-space">
      <h2 className="v2-card-h">
        What’s taking space
        <span className="ui-muted">{place.name}</span>
      </h2>
      <Treemap items={items} height={136} />
    </Card>
  );
}

function PlaceRow({ p }: { p: HomeData['places'][number] }) {
  const total = p.total ?? 0;
  const kinds = p.by_kind ?? {};
  const sum = Object.values(kinds).reduce((a, b) => a + b, 0);
  // Space by kind, and the rest of what is used (other files, other folders on the disk) as Other.
  const segs = Object.entries(kinds).map(([k, b]) => ({ value: b, color: KIND_COLORS[k] ?? KIND_COLORS.other, label: KIND_WORD[k] ?? k }));
  if (p.used && p.used > sum) segs.push({ value: p.used - sum, color: 'var(--kind-other)', label: 'Other' });
  return (
    <button className="v2-place" onClick={() => browse(p.path)}>
      <span className="v2-place-top">
        <b className="ui-ell">{p.name}</b>
        {!p.writable && <Icon name="lock" size={12} />}
        <span className="ui-muted ui-num" style={{ marginLeft: 'auto' }}>
          {p.used != null ? fmtBytes(p.used) : '—'}
          {total ? ` of ${fmtBytes(total)}` : ''}
        </span>
      </span>
      <Meter height={8} segs={segs} total={total || undefined} label={`${p.name}: ${segs.map((s) => `${s.label} ${fmtBytes(s.value)}`).join(', ')}`} />
    </button>
  );
}

export function ContinueCard({ o }: { o: Organization }) {
  const idx = STAGES.indexOf(o.stage);
  const primary =
    o.state === 'clarifying' ? (
      <Button size="sm" variant="primary" iconRight="arrowRight" onClick={() => go({ view: 'org', id: o.id, stage: 'clarify' })}>
        {o.questions_open ? `Answer ${plural(o.questions_open, 'question')}` : 'Answer'}
      </Button>
    ) : o.state === 'ready' ? (
      <Button size="sm" onClick={() => go({ view: 'org', id: o.id })}>
        Review
      </Button>
    ) : o.state === 'stale' ? (
      <Button size="sm" icon="refresh" onClick={() => void orgAction(o.id, 'look-again')}>
        Look again
      </Button>
    ) : (
      <span style={{ display: 'flex', gap: 6 }}>
        <Button size="sm" onClick={() => go({ view: 'org', id: o.id })}>
          Open
        </Button>
        {o.state === 'understanding' && o.sections.some((s) => s.source?.kind === 'photos_job') && (
          <Button size="sm" variant="ghost" icon="pause" onClick={() => void orgAction(o.id, 'pause')}>
            Pause
          </Button>
        )}
      </span>
    );
  const p = o.progress;
  return (
    <Card pad className="v2-cont-card">
      <div className="v2-cont-top">
        <span className="v2-start-ic sm" style={{ ['--kc' as string]: o.lenses[0] === 'photos' ? 'var(--k-image)' : 'var(--k-folder)' }} aria-hidden="true">
          <Icon name={lensIcon(o)} size={17} />
        </span>
        <div className="grow">
          <h3 className="ui-ell">
            {o.title} {o.state === 'clarifying' && <ClaudeTag>Claude asks</ClaudeTag>}
          </h3>
          <div className="ui-muted" style={{ fontSize: 12 }}>
            {o.sections.reduce((a, s) => a + (s.pending || 0), 0).toLocaleString() || '—'} {o.lenses[0] === 'photos' ? 'photos' : 'items'} · started {timeAgo(o.created_at)}
          </div>
        </div>
      </div>
      <StageBar o={o} />
      <p className="v2-cont-text">
        {o.status.since ? `Not responding since ${new Date(o.status.since).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : o.status.text}
        {p?.total && o.status.running ? ` · ${(p.done ?? 0).toLocaleString()} of ${p.total.toLocaleString()}` : ''}
      </p>
      {o.status.running && p?.total ? <ProgressBar value={(p.done ?? 0) / p.total} thin flowing label={o.title} /> : null}
      <div className="v2-cont-foot">
        {primary}
        <span className="ui-muted" style={{ fontSize: 12 }}>
          {o.stage[0].toUpperCase() + o.stage.slice(1)} · {idx + 1} of 6
        </span>
      </div>
    </Card>
  );
}
