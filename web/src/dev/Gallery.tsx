// The component gallery (#/dev/ui): every component of web/src/ui in the current theme and motion mode,
// with switches for both. scripts/ui/check.mjs opens it in light, dark and reduced motion and fails on a
// console error, and checks that no transform animation runs with reduced motion.
import { useEffect, useState, type ReactNode } from 'react';
import { m } from 'motion/react';
import '../ui/ui.css';
import './gallery.css';
import { Icon, ICON_NAMES, KindGlyph } from '../icons';
import { setDensity, useDensity, type Density } from '../shellpref';
import { ServiceMark } from '../ui/ServiceMark';
import { MotionProvider, setMotionPref, useMotionPref, gentle, type MotionPref } from '../motion';
import {
  AppMark,
  Button,
  ByClaude,
  Card,
  ChangeBadge,
  Checkbox,
  Chip,
  ClaudeAvatar,
  ClaudeSay,
  CountUp,
  Drawer,
  FileIcon,
  FileRow,
  IconButton,
  Input,
  Kbd,
  MOD,
  PhotoTile,
  Pill,
  Popover,
  ProgressBar,
  ProgressRing,
  Radio,
  Segmented,
  Sheet,
  Spinner,
  Stepper,
  Switch,
  Tabs,
  Toaster,
  Tooltip,
  Tree,
  Well,
  Tag,
  ClaudeTag,
  ChangeTag,
  Status,
  CountBadge,
  FilterChip,
  Meter,
  Legend,
  Treemap,
  BarSpark,
  RingMeter,
  Skeleton,
  EmptyState,
  Banner,
  StepList,
  ObjChip,
  Dialog,
  type Anchor,
  type ToastItem,
} from '../ui';

type Theme = 'light' | 'dark';

const STEPS = [
  { key: 'understand', label: 'Understand' },
  { key: 'clarify', label: 'Clarify', count: 4 },
  { key: 'propose', label: 'Propose' },
  { key: 'refine', label: 'Refine' },
  { key: 'apply', label: 'Apply' },
  { key: 'done', label: 'Done' },
] as const;
type StepKey = (typeof STEPS)[number]['key'];

let tid = 1;

export default function Gallery() {
  return (
    <MotionProvider features="max">
      <GalleryBody />
    </MotionProvider>
  );
}

function GalleryBody() {
  const [theme, setTheme] = useState<Theme>(() => (document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'));
  const motion = useMotionPref();
  const [seg, setSeg] = useState<'list' | 'grid' | 'columns'>('list');
  const [tab, setTab] = useState<'now' | 'needs' | 'history'>('now');
  const [sw, setSw] = useState(true);
  const [ck, setCk] = useState(true);
  const [rd, setRd] = useState<'a' | 'b'>('a');
  const [step, setStep] = useState<StepKey>('clarify');
  const [pct, setPct] = useState(0.42);
  const [count, setCount] = useState(212);
  const [pop, setPop] = useState<Anchor | null>(null);
  const [sheet, setSheet] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [sel, setSel] = useState<string | null>('downloads');
  const density = useDensity();
  const [filter, setFilter] = useState('all');
  const [dialog, setDialog] = useState(false);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  useEffect(() => {
    document.title = 'Components · Agentic Filesystem';
  }, []);

  const addToast = (undo: boolean) =>
    setToasts((t) => [
      ...t,
      undo
        ? { id: tid++, text: 'Moved 3 items to Movies', detail: 'Media › Movies · applied in 1.2 s', tone: 'ok', total: 6000, timerKey: tid, actions: [{ label: 'Details', run: () => {} }, { label: 'Undo', run: () => {} }] }
        : { id: tid++, text: 'Renamed “scan_001.pdf” to “Lease 2024.pdf”', tone: 'ok' },
    ]);
  const stepIdx = STEPS.findIndex((s) => s.key === step);

  return (
    <div className="gal ui-root" data-testid="gallery">
      <header className="gal-head">
        <AppMark size={28} />
        <h1>Components</h1>
        <span className="ui-muted">Lagoon 2 · {theme} · {density} · motion {motion}</span>
        <span style={{ flex: 1 }} />
        <Segmented<Theme>
          label="Theme"
          value={theme}
          onChange={setTheme}
          options={[
            { value: 'light', label: 'Light', icon: 'sun' },
            { value: 'dark', label: 'Dark', icon: 'moon' },
          ]}
        />
        <Segmented<Density>
          label="Density"
          value={density}
          onChange={setDensity}
          options={[
            { value: 'comfortable', label: 'Comfortable' },
            { value: 'compact', label: 'Compact' },
          ]}
        />
        <Segmented<MotionPref>
          label="Motion"
          value={motion}
          onChange={setMotionPref}
          options={[
            { value: 'system', label: 'System' },
            { value: 'reduced', label: 'Reduced' },
            { value: 'full', label: 'Full' },
          ]}
        />
        <Button variant="ghost" size="sm" icon="back" onClick={() => (location.hash = '')}>
          Back to the app
        </Button>
      </header>

      <main className="gal-grid">
        <Section title="Buttons">
          <div className="gal-row">
            <Button variant="primary" icon="check">
              Approve and apply
            </Button>
            <Button>Secondary</Button>
            <Button variant="ghost">Ghost</Button>
            <Button variant="claude" icon="spark">
              Ask about this
            </Button>
            <Button variant="danger" icon="trash">
              Recycle
            </Button>
          </div>
          <div className="gal-row">
            <Button size="xs">24 px</Button>
            <Button size="sm">28 px</Button>
            <Button>32 px</Button>
            <Button size="lg" variant="primary">
              40 px
            </Button>
            <Button busy>Testing…</Button>
            <Button variant="ok" icon="check">
              Tested
            </Button>
            <Button disabled>Disabled</Button>
          </div>
          <div className="gal-row">
            <IconButton icon="panelRight" label="Inspector" on />
            <IconButton icon="chat" label="Ask Claude" dot />
            <IconButton icon="more" label="More" bordered />
            <Tooltip text="Command palette" kbd={`${MOD}K`}>
              <IconButton icon="command" label="Command palette" />
            </Tooltip>
          </div>
        </Section>

        <Section title="Segmented, tabs and fields">
          <div className="gal-row">
            <Segmented
              label="View"
              iconOnly
              value={seg}
              onChange={setSeg}
              options={[
                { value: 'list', icon: 'list', aria: 'List' },
                { value: 'grid', icon: 'grid', aria: 'Icons' },
                { value: 'columns', icon: 'columns', aria: 'Columns' },
              ]}
            />
            <Tabs
              idBase="gal"
              label="Activity"
              value={tab}
              onChange={setTab}
              tabs={[
                { value: 'now', label: 'Now', count: 3 },
                { value: 'needs', label: 'Needs you', count: 2 },
                { value: 'history', label: 'History' },
              ]}
            />
          </div>
          <div className="gal-row">
            <Input icon="search" placeholder="Search files, or describe a photo" trailing={<Kbd>/</Kbd>} wrapClass="gal-grow" />
          </div>
          <div className="gal-row">
            <Switch checked={sw} onChange={setSw} aria-label="Describe the hard ones" />
            <Checkbox checked={ck} onChange={setCk} label="Keep the best of all 353" />
            <Radio name="g" checked={rd === 'a'} onChange={() => setRd('a')} label="A copy you keep as-is" />
            <Radio name="g" checked={rd === 'b'} onChange={() => setRd('b')} label="A folder you still use" />
          </div>
        </Section>

        <Section title="Chips, pills and Claude">
          <div className="gal-row">
            <Chip>Neutral</Chip>
            <Chip outline icon="tag">
              Outline
            </Chip>
            <Chip tone="accent">Accent</Chip>
            <Chip tone="claude">Claude</Chip>
            <Chip onRemove={() => {}} removeLabel="Remove the chip">
              Removable
            </Chip>
          </div>
          <div className="gal-row">
            <Pill tone="ok">Connected</Pill>
            <Pill tone="warn">Needs a key</Pill>
            <Pill tone="danger">Can’t connect</Pill>
            <Pill tone="info">Found, not set up</Pill>
            <Pill tone="run" icon="spin">
              Running
            </Pill>
            <Pill tone="claude">4 questions</Pill>
            <Pill tone="neutral">Off</Pill>
          </div>
          <div className="gal-row">
            <ClaudeAvatar size="sm" />
            <ClaudeAvatar />
            <ClaudeAvatar size="lg" />
            <ByClaude />
            <Spinner />
            <Spinner claude />
            <Kbd>{MOD}J</Kbd>
          </div>
          <ClaudeSay>
            <div className="gal-row" style={{ marginBottom: 6 }}>
              <ByClaude>Node.js project, kept whole</ByClaude>
            </div>
            It has a package.json, a src folder and its own git history. I never tidy inside a project.
          </ClaudeSay>
        </Section>

        <Section title="Progress">
          <ProgressBar value={pct} flowing label="Reading files" valueText={`${Math.round(pct * 100)}%`} />
          <ProgressBar value={0.7} thin tone="claude" label="Describing photos" />
          <ProgressBar value={null} label="Starting" />
          <div className="gal-row">
            <ProgressRing value={pct} label="Understanding" />
            <ProgressRing value={1} tone="ok" label="Done" />
            <ProgressRing value={pct} size={76} label="Reading your photos">
              {Math.round(pct * 100)}%
            </ProgressRing>
            <span style={{ fontSize: 24, fontWeight: 650 }}>
              <CountUp value={count} />
            </span>
            <Button size="sm" onClick={() => (setPct((p) => (p >= 0.95 ? 0.1 : p + 0.17)), setCount((c) => c + 37))}>
              Advance
            </Button>
          </div>
          <Stepper steps={[...STEPS]} current={step} doneUpTo={stepIdx - 1} onSelect={setStep} label="Gallery stages" />
          <div className="gal-row">
            <Button size="sm" onClick={() => setStep(STEPS[Math.min(STEPS.length - 1, stepIdx + 1)].key)}>
              Next stage
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setStep('understand')}>
              Reset
            </Button>
          </div>
        </Section>

        <Section title="Cards and wells">
          <div className="gal-cards">
            <Card pad interactive>
              <div className="gal-row">
                <FileIcon kind="image" />
                <strong>Camera Uploads</strong>
              </div>
              <p className="ui-muted">4,120 photos · started yesterday</p>
            </Card>
            <Well pad>
              <strong>Left out on purpose:</strong> 214 icons, 38 hidden and system files.
            </Well>
          </div>
        </Section>

        <Section title="Tree and rows">
          <Tree
            label="Proposal"
            selected={sel}
            onSelect={setSel}
            defaultExpanded={['downloads']}
            nodes={[
              {
                id: 'downloads',
                label: 'Downloads',
                kind: 'folder',
                meta: '1,284 items',
                children: [
                  { id: 'docs', label: 'Documents', kind: 'folder', change: 'new', meta: '46' },
                  { id: 'cloud', label: 'CloudProject', kind: 'code', change: 'kept', meta: '2,318' },
                  { id: 'report', label: 'Report.docx', kind: 'doc', change: 'renamed' },
                  { id: 'trip', label: 'Trip photos 2019', kind: 'image', change: 'moved', meta: '812' },
                ],
              },
            ]}
          />
          <div className="gal-row">
            <ChangeBadge change="new" />
            <ChangeBadge change="moved" />
            <ChangeBadge change="renamed" />
            <ChangeBadge change="kept" />
          </div>
          <FileRow name="CloudProject" kind="folder" size="412 MB" kindLabel="Folder" date="Mar 3, 2024" note="Node.js project · kept whole" noteByClaude selected />
          <FileRow name="invoice-0042.pdf" kind="doc" size="25 KB" kindLabel="PDF document" date="Mar 5, 2024" note="Invoice from Example Co. · Mar 2024" />
          <div className="gal-row">
            <PhotoTile alt="Synthetic photo, a lake" keeper topPick />
            <PhotoTile alt="Synthetic photo, a copy" recycle keeper={false} />
            <PhotoTile alt="Synthetic photo" actions={<Button size="xs">Keep this</Button>} />
          </div>
        </Section>

        <Section title="Overlays and toasts">
          <div className="gal-row">
            <Button onClick={(e) => setPop({ x: e.currentTarget.getBoundingClientRect().left, y: e.currentTarget.getBoundingClientRect().bottom + 6 })}>Popover</Button>
            <Button onClick={() => setSheet(true)}>Sheet</Button>
            <Button onClick={() => setDrawer(true)}>Drawer</Button>
            <Button onClick={() => addToast(true)} data-testid="toast-undo">
              Toast with Undo
            </Button>
            <Button variant="ghost" onClick={() => addToast(false)}>
              Plain toast
            </Button>
          </div>
          <m.div className="gal-flip" initial={{ opacity: 0, y: 6, scale: 0.98 }} animate={{ opacity: 1, y: 0, scale: 1 }} transition={gentle} data-testid="gal-enter">
            Enters with y 6 px and scale 0.98 (gentle); with reduced motion it only fades.
          </m.div>
        </Section>

        <Section title="Tags, status, counts and filters">
          <div className="gal-row">
            <Tag icon="code">Code project</Tag>
            <Tag>Kept whole</Tag>
            <ClaudeTag>by Claude</ClaudeTag>
            <ClaudeTag>Claude asks</ClaudeTag>
            <Tag tone="warn" icon="alert">
              Synced folder
            </Tag>
            <Tag outline>Revision 2</Tag>
          </div>
          <div className="gal-row">
            <ChangeTag kind="added" />
            <ChangeTag kind="moved" />
            <ChangeTag kind="renamed" />
            <ChangeTag kind="recycled" />
            <ChangeTag kind="kept" />
            <ChangeTag kind="moved" count={70} />
          </div>
          <div className="gal-row">
            <Status tone="ok">Ready</Status>
            <Status tone="run">Running</Status>
            <Status tone="claude">Claude asks</Status>
            <Status tone="warn">Not responding</Status>
            <Status tone="bad">Failed</Status>
            <Status tone="off">Not found</Status>
          </div>
          <div className="gal-row">
            <CountBadge n={3} label="3 need you" />
            <CountBadge n={12} tone="accent" />
            <CountBadge n={4} tone="claude" />
            <CountBadge n={120} tone="soft" />
            <span className="gal-grow" />
            {['all', 'photos', 'people'].map((f) => (
              <FilterChip key={f} on={filter === f} icon={f === 'people' ? 'users' : f === 'photos' ? 'image' : undefined} onClick={() => setFilter(f)}>
                {f[0].toUpperCase() + f.slice(1)}
              </FilterChip>
            ))}
          </div>
        </Section>

        <Section title="Kinds, services and colour">
          <div className="gal-row">
            {['folder', 'image', 'video', 'audio', 'doc', 'code', 'archive', 'other'].map((k) => (
              <KindGlyph key={k} kind={k} size={24} />
            ))}
            <KindGlyph kind="doc" ext="pdf" size={24} />
            <KindGlyph kind="doc" ext="xlsx" size={24} />
            <KindGlyph kind="folder" project size={24} />
          </div>
          <div className="gal-row">
            {[
              ['plex', 'Plex Media Server'],
              ['qbittorrent', 'qBittorrent'],
              ['immich', 'Immich'],
              ['radarr', 'Radarr'],
              ['syncthing', 'Syncthing'],
              ['ollama', 'Ollama'],
              ['paperless', 'Paperless-ngx'],
              ['slskd', 'slskd (Soulseek)'],
              ['stash', 'Stash'],
            ].map(([k, t]) => (
              <ServiceMark key={k} kind={k} title={t} />
            ))}
          </div>
          <div className="gal-swatches">
            {['accent-9', 'accent-3', 'claude-9', 'claude-3', 'ok-9', 'warn-9', 'danger-9', 'info-9', 'violet-9'].map((c) => (
              <span key={c} style={{ background: `var(--${c})` }} title={c} />
            ))}
          </div>
          <Legend items={['people', 'food', 'nature', 'places', 'events', 'pets'].map((c) => ({ color: `var(--cat-${c})`, label: c[0].toUpperCase() + c.slice(1) }))} />
        </Section>

        <Section title="Meters and charts">
          <Meter
            height={8}
            segs={[
              { value: 40, color: 'var(--kind-video)', label: 'Video' },
              { value: 22, color: 'var(--kind-image)', label: 'Photos' },
              { value: 18, color: 'var(--kind-code)', label: 'Code' },
            ]}
            total={100}
          />
          <Legend
            items={[
              { color: 'var(--kind-video)', label: 'Video 40%' },
              { color: 'var(--kind-image)', label: 'Photos 22%' },
              { color: 'var(--kind-code)', label: 'Code 18%' },
            ]}
          />
          <Treemap
            height={120}
            items={[
              { key: 'a', label: 'Phone photos', value: 24, sub: '2.4 GB', color: 'var(--viz-1)' },
              { key: 'b', label: 'Movies', value: 11, sub: '1.1 GB', color: 'var(--viz-2)' },
              { key: 'c', label: 'Music', value: 8, sub: '0.8 GB', color: 'var(--viz-3)' },
              { key: 'd', label: 'Camera Uploads', value: 9, sub: '0.9 GB', color: 'var(--viz-4)' },
              { key: 'e', label: 'Docs', value: 4, sub: '0.4 GB', color: 'var(--viz-5)' },
              { key: 'f', label: 'Code', value: 2, sub: '0.2 GB', color: 'var(--viz-6)' },
            ]}
          />
          <div className="gal-row" style={{ alignItems: 'flex-end' }}>
            <div style={{ width: 200 }}>
              <BarSpark values={[120, 260, 80, 340, 190, 60, 300]} labels={['M', 'T', 'W', 'T', 'F', 'S', 'S']} label="Files organized this week" />
            </div>
            <RingMeter value={0.62} label="GPU memory 62%">
              62%
            </RingMeter>
          </div>
        </Section>

        <Section title="Agent steps">
          <StepList
            steps={[
              { state: 'done', text: <>Read <ObjChip>Downloads</ObjChip></>, time: '0.4 s' },
              { state: 'done', text: 'Compared contents: 25 exact copies', time: '3.1 s' },
              { state: 'run', text: <>Checking <ObjChip icon="code">CloudProject</ObjChip></>, time: '1.0 s' },
              { state: 'wait', text: 'Waiting for your answer' },
              { state: 'fail', text: 'Ollama didn’t answer · retrying in 30 s' },
              { state: 'todo', text: 'Write the plan' },
            ]}
          />
        </Section>

        <Section title="Empty, loading, error">
          <EmptyState icon="activity" title="Nothing running" claude action={<Button size="sm">Organize a folder</Button>}>
            Changes you make show up here, each with Undo.
          </EmptyState>
          <Skeleton kind="row" count={4} delay={0} />
          <Banner title="Immich isn’t answering." action={<Button size="sm" variant="ghost">Retry</Button>}>
            Plans still protect its folders.
          </Banner>
          <div className="gal-row">
            <Button variant="danger" icon="trash" onClick={() => setDialog(true)}>
              Empty the Recycle Bin…
            </Button>
          </div>
        </Section>

        <Section title="Type">
          <div style={{ font: 'var(--t-display)', letterSpacing: 'var(--tr-display)' }}>Good evening</div>
          <div style={{ font: 'var(--t-title-l)', letterSpacing: 'var(--tr-title-l)' }}>Organize Downloads</div>
          <div style={{ font: 'var(--t-title)' }}>Needs you</div>
          <div style={{ font: 'var(--t-body-l)' }}>Body large, 14/20: Claude’s words and prose.</div>
          <div style={{ font: 'var(--t-body)' }}>Body, 13/18: the UI’s base size.</div>
          <div style={{ font: 'var(--t-sm)', color: 'var(--text-3)' }}>Small, 12/16: meta and captions · 1,204 of 1,946</div>
          <div className="ui-mono">library/Downloads/Taxes/2023</div>
        </Section>

        <Section title="Icons (Phosphor, Regular · Fill · Duotone)">
          <div className="gal-row">
            {['home', 'folder', 'wand', 'activity', 'sliders', 'drive', 'image', 'plug'].map((n) => (
              <span key={n} className="gal-wt">
                <Icon name={n} size={20} />
                <Icon name={n} size={20} weight="fill" />
                <Icon name={n} size={24} weight="duotone" />
              </span>
            ))}
          </div>
          <div className="gal-icons">
            {ICON_NAMES.filter((n) => n !== 'blank').map((n) => (
              <span key={n} title={n}>
                <Icon name={n} size={20} />
              </span>
            ))}
          </div>
        </Section>
      </main>

      <Popover open={!!pop} anchor={pop} onClose={() => setPop(null)} label="Example menu">
        <div className="ui-menu">
          <button className="ui-menu-item" onClick={() => setPop(null)}>
            <Icon name="wand" />
            Organize…
          </button>
          <button className="ui-menu-item" onClick={() => setPop(null)}>
            <Icon name="spark" />
            Ask about this <span className="kb"><Kbd>{MOD}J</Kbd></span>
          </button>
        </div>
      </Popover>
      <Sheet
        open={sheet}
        onClose={() => setSheet(false)}
        title="A sheet"
        footer={
          <>
            <Button variant="ghost" onClick={() => setSheet(false)}>
              Cancel
            </Button>
            <Button variant="primary" onClick={() => setSheet(false)}>
              Done
            </Button>
          </>
        }
      >
        Sheets slide 24 px and fade in (gentle); the scrim fades in 150 ms.
      </Sheet>
      <Drawer open={drawer} onClose={() => setDrawer(false)} label="Ask Claude" modal>
        <div style={{ padding: 16 }} className="gal-row">
          <ClaudeAvatar />
          <strong style={{ flex: 1 }}>Ask Claude</strong>
          <IconButton icon="x" label="Close" size="sm" onClick={() => setDrawer(false)} />
        </div>
      </Drawer>
      <Dialog
        open={dialog}
        onClose={() => setDialog(false)}
        title="Empty the Recycle Bin of library?"
        danger
        actions={
          <>
            <Button onClick={() => setDialog(false)} data-autofocus>
              Cancel
            </Button>
            <Button variant="danger-solid" onClick={() => setDialog(false)}>
              Empty it
            </Button>
          </>
        }
      >
        31 items (167 KB) are deleted for good. This can’t be undone.
      </Dialog>
      <Toaster toasts={toasts} onDismiss={(id) => setToasts((t) => t.filter((x) => x.id !== id))} />
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="gal-sec">
      <h2>{title}</h2>
      {children}
    </section>
  );
}
