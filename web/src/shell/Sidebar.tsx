// The sidebar (Lagoon 2, COMPONENTS §1): on the canvas, dimmer than the content. Brand, Search (⌘K), Home, Activity
// (the page; the running count opens a quick glance), Places (size or a lock), Favorites, Organizing (each with its
// status line and a count, a tick or a small meter), and the footer: Settings and Claude's status. The selected row
// is a raised surface with the Fill icon in teal. In Settings the sidebar becomes Settings' own navigation.
import { useEffect, useRef, useState } from 'react';
import { Icon } from '../icons';
import { AppMark, ClaudeAvatar, CountBadge, IconButton, Kbd, MOD, Pill, ProgressRing, Status } from '../ui';
import { dropProps } from '../dnd';
import { ctxProps } from '../menu';
import { focusComposer, getState as getMain, useStore } from '../store';
import { baseName, fmtBytes, plural } from '../util';
import { SETTINGS_SECTIONS } from '../settings2/sections';
import { browse, go, routeBeforeSettings, setSidebarCollapsed, setV2, useV2, type Organization, type StatusLine } from './v2store';

/** A favorite's icon from its name (Downloads, Camera Uploads, Documents...). */
export function folderIcon(p: string) {
  const n = baseName(p).toLowerCase();
  if (/download/.test(n)) return 'inbox';
  if (/camera|dcim|photo|picture/.test(n)) return 'camera';
  if (/doc|paper|scan/.test(n)) return 'doc';
  if (/movie|film|video|tv/.test(n)) return 'film';
  if (/music|audio/.test(n)) return 'music';
  if (/backup|archive/.test(n)) return 'archive';
  return 'folder';
}
export const lensIcon = (o: Pick<Organization, 'lenses'>) => (o.lenses.length > 1 ? 'layers' : o.lenses[0] === 'photos' ? 'image' : 'folder');

/** An organization's status line (Organizing page and cards): a ring while running, a clay tag for Claude's questions,
 * a tick, a warning. */
export function OrgStatus({ s, compact }: { s: StatusLine; compact?: boolean }) {
  if (s.since)
    return (
      <span className="s warn">
        <Icon name="alert" size={12} />
        {s.text}
      </span>
    );
  if (s.tone === 'claude')
    return (
      <span className="s">
        <Pill tone="claude" icon="question">
          {s.text}
        </Pill>
      </span>
    );
  if (s.running)
    return (
      <span className="s">
        <ProgressRing value={s.ring} size={12} label={s.text} />
        {s.text}
      </span>
    );
  const icon = s.tone === 'ok' ? 'check' : s.tone === 'danger' ? 'alert' : s.tone === 'warn' ? 'alert' : s.tone === 'neutral' ? 'undo' : 'info';
  return (
    <span className={'s ' + (s.tone === 'ok' || s.tone === 'danger' || s.tone === 'warn' ? s.tone : '')} title={compact ? s.text : undefined}>
      {s.tone === 'ok' && s.ring === 1 && !s.undo ? <ProgressRing value={1} tone="ok" size={12} label={s.text} /> : <Icon name={icon} size={12} />}
      {s.text}
    </span>
  );
}

/** A place's menu (right-click, a long press, or the Menu key): its Recycle Bin, Organize…, and Settings → Places. */
export function placeMenu(path: string, trash: { for: string; path: string; exists?: boolean }[]) {
  const bin = [...trash].sort((a, b) => b.for.length - a.for.length).find((t) => path === t.for || path.startsWith(t.for + '/'));
  return [
    [
      { label: 'Open', icon: 'folderOpen', run: () => browse(path) },
      bin && { label: bin.exists === false ? 'Recycle Bin (empty)' : 'Open the Recycle Bin', icon: 'trash', disabled: bin.exists === false, run: () => browse(bin.path) },
    ],
    [{ label: 'Places in Settings', icon: 'settings', run: () => go({ view: 'settings', section: 'places' }) }],
  ];
}

/** The trailing mark of an organization row: Claude's questions (a clay count: identity, not alarm), a small meter
 * while it runs, a dot when it is ready or stuck. */
function OrgTrail({ o }: { o: Organization }) {
  const s = o.status;
  if (s.since) return <span className="v2-dot warn" title={s.text} />;
  if (s.tone === 'claude' || o.questions_open) return <CountBadge n={o.questions_open || s.questions || 1} tone="claude" label={`${o.questions_open || s.questions || 1} questions`} />;
  if (s.running) return <span className="v2-minimeter" aria-hidden="true"><i style={{ width: `${Math.round((s.ring ?? 0.1) * 100)}%` }} /></span>;
  if (s.needs_you) return <span className="v2-dot ok" title={s.text} />;
  if (s.tone === 'danger') return <span className="v2-dot bad" title={s.text} />;
  return null;
}

export function Sidebar() {
  const route = useV2((s) => s.route);
  if (route.view === 'settings') return <SettingsSidebar section={String((route as { section?: string }).section ?? 'general')} />;
  return <AppSidebar />;
}

function NavIcon({ name, on }: { name: string; on: boolean }) {
  return <Icon name={name} size={18} weight={on ? 'fill' : 'regular'} />;
}

function AppSidebar() {
  const roots = useStore((s) => s.roots);
  const trash = useStore((s) => s.trash);
  const favorites = useStore((s) => s.favorites);
  const cwd = useStore((s) => s.cwd);
  const dropTarget = useStore((s) => s.dropTarget);
  const online = useStore((s) => s.agentOnline);
  const route = useV2((s) => s.route);
  const orgs = useV2((s) => s.orgs);
  const loaded = useV2((s) => s.orgsLoaded);
  const summary = useV2((s) => s.activity?.summary ?? null);
  const actOpen = useV2((s) => s.activityOpen);
  const actRef = useRef<HTMLButtonElement>(null);
  const browsing = route.view === 'browse';
  const month = Date.now() - 30 * 86_400_000;
  const shown = orgs.filter((o) => !['done', 'done_with_skips', 'undone'].includes(o.state) || o.updated_at > month).slice(0, 12);
  const curOrg = route.view === 'org' ? (route as { id: string }).id : null;
  const running = summary?.running ?? 0;
  const collapsed = useV2((s) => s.sidebarCollapsed);

  return (
    <nav className="v2-side" aria-label="Places and organizations">
      <div className="v2-brand">
        <AppMark size={28} />
        <div className="wm">
          <b>Agentic Filesystem</b>
          <small>{plural(roots.length, 'place')}</small>
        </div>
        <IconButton
          icon="sidebar"
          label={collapsed ? 'Show the sidebar' : 'Hide the sidebar'}
          size="sm"
          onClick={() => setSidebarCollapsed(!collapsed)}
          className="v2-hide-narrow v2-side-hide"
          aria-expanded={!collapsed}
        />
      </div>
      <button className="v2-cmdk" onClick={() => setV2({ paletteOpen: true })} aria-keyshortcuts="Control+K Meta+K">
        <Icon name="search" size={15} />
        <span>Search</span>
        <Kbd>{MOD}K</Kbd>
      </button>
      <div className="v2-side-scroll">
        <button className={'v2-nav' + (route.view === 'home' ? ' on' : '')} onClick={() => go({ view: 'home' })} aria-current={route.view === 'home' ? 'page' : undefined}>
          <NavIcon name="home" on={route.view === 'home'} />
          <span className="nm">Home</span>
        </button>
        <div className={'v2-nav-pair' + (route.view === 'activity' ? ' on' : '')}>
          <button className={'v2-nav' + (route.view === 'activity' ? ' on' : '')} onClick={() => (setV2({ activityOpen: false }), go({ view: 'activity' }))} aria-current={route.view === 'activity' ? 'page' : undefined}>
            <NavIcon name="activity" on={route.view === 'activity'} />
            <span className="nm">Activity</span>
          </button>
          <button
            ref={actRef}
            className={'v2-glance' + (actOpen ? ' on' : '')}
            onClick={() => setV2((s) => ({ activityOpen: !s.activityOpen }))}
            aria-haspopup="dialog"
            aria-expanded={actOpen}
            title={summary?.line ?? 'Activity'}
            data-activity-anchor
          >
            {running ? (
              <Status tone="run" className="ui-num">
                {running}
              </Status>
            ) : summary?.failed ? (
              <Status tone="bad" className="ui-num">
                {summary.failed}
              </Status>
            ) : summary?.needs_you ? (
              <CountBadge n={summary.needs_you} tone="soft" />
            ) : (
              <Icon name="chevronDown" size={12} className="idle" />
            )}
            <span className="ui-sr"> quick look at activity{summary ? `: ${summary.line}` : ''}</span>
          </button>
        </div>

        <h2 className="v2-nav-h">
          Places
          <IconButton icon="plus" label="Places in Settings" size="xs" onClick={() => go({ view: 'settings', section: 'places' })} />
        </h2>
        {roots.map((r) => {
          const on = browsing && (cwd === r.path || (r.path !== '/' && cwd.startsWith(r.path + '/')) || (r.path === '/' && !roots.some((x) => x.path !== '/' && (cwd === x.path || cwd.startsWith(x.path + '/')))));
          const pct = r.total && r.used != null ? r.used / r.total : null;
          return (
            <button
              key={r.path}
              className={'v2-nav place' + (on && !favorites.includes(cwd) ? ' on' : '') + (dropTarget === r.path ? ' drop' : '')}
              onClick={() => browse(r.path)}
              aria-current={on ? 'page' : undefined}
              aria-haspopup="menu"
              title={pct != null ? `${r.name}: ${fmtBytes(r.used ?? 0)} of ${fmtBytes(r.total ?? 0)} used` : r.name}
              {...dropProps(r.path)}
              {...ctxProps(() => placeMenu(r.path, trash), r.name)}
            >
              <NavIcon name={r.kind === 'share' ? 'server' : 'drive'} on={on && !favorites.includes(cwd)} />
              <span className="nm">{r.name}</span>
              <span className="cnt">
                {r.writable === false ? (
                  <Icon name="lock" size={14} />
                ) : r.used != null ? (
                  fmtBytes(r.used)
                ) : r.totalSize != null ? (
                  fmtBytes(r.totalSize)
                ) : null}
                {r.writable === false && <span className="ui-sr">read-only</span>}
              </span>
            </button>
          );
        })}

        <h2 className="v2-nav-h">Favorites</h2>
        {favorites.length === 0 && <p className="v2-side-empty">Pin folders you open often: Add to Favorites in any folder’s menu.</p>}
        {favorites.map((f) => {
          const on = browsing && cwd === f;
          return (
            <button key={f} className={'v2-nav' + (on ? ' on' : '') + (dropTarget === f ? ' drop' : '')} onClick={() => browse(f)} title={f} aria-current={on ? 'page' : undefined} {...dropProps(f)}>
              <NavIcon name={folderIcon(f)} on={on} />
              <span className="nm">{baseName(f) || f}</span>
            </button>
          );
        })}

        <h2 className="v2-nav-h">
          Organizing
          <IconButton icon="plus" label="Organize a folder" size="xs" onClick={() => setV2({ paletteOpen: true })} />
        </h2>
        {loaded && shown.length === 0 && <p className="v2-side-empty">Pick a folder to organize: Organize in its menu. Nothing changes until you approve.</p>}
        {shown.map((o) => (
          <button key={o.id} className={'v2-nav org' + (curOrg === o.id ? ' on' : '')} onClick={() => go({ view: 'org', id: o.id })} aria-current={curOrg === o.id ? 'page' : undefined} title={collapsed ? `${o.title}: ${o.status.text}` : undefined}>
            <NavIcon name={lensIcon(o)} on={curOrg === o.id} />
            <span className="two">
              <span className="t">{o.title}</span>
              <span className="sub" title={o.claude?.line ?? undefined}>
                {o.status.since ? `Not responding · ${o.status.text}` : o.status.text}
                {o.claude?.current && o.claude.current.state !== 'done' ? (o.claude.current.waiting ? ` · Claude waiting: ${o.claude.current.waiting}` : o.claude.current.state === 'claimed' ? ' · Claude working' : '') : ''}
              </span>
            </span>
            <span className="trail">
              <OrgTrail o={o} />
            </span>
          </button>
        ))}
      </div>

      <div className="v2-side-foot">
        <button className={'v2-nav' + (route.view === 'settings' ? ' on' : '')} onClick={() => go({ view: 'settings', section: 'general' })}>
          <NavIcon name="settings" on={false} />
          <span className="nm">Settings</span>
        </button>
        <button className="v2-nav claude-row" onClick={() => focusComposer()} title={online ? 'Ask Claude' : 'Claude is offline: requests wait in the queue'}>
          <ClaudeAvatar size="sm" />
          <span className="nm">Claude</span>
          <Status tone={online ? 'ok' : 'off'}>{online ? 'Online' : 'Offline'}</Status>
        </button>
      </div>
    </nav>
  );
}

/** In Settings the sidebar is Settings' navigation: Back to the app (Esc), the title, the seven sections. */
function back() {
  const r = routeBeforeSettings();
  if (r?.view === 'browse') {
    const cwd = getMain().cwd;
    if (cwd) return browse(cwd);
  }
  go(r && r.view !== 'settings' ? r : { view: 'home' });
}

function SettingsSidebar({ section }: { section: string }) {
  const [badge, setBadge] = useState(0);
  const [health, setHealth] = useState<string | null>(null);
  useEffect(() => {
    fetch('/api/v1/integrations')
      .then((r) => r.json())
      .then((d) => setBadge((d.integrations as { state: string; last_test?: { ok: boolean } | null }[]).filter((r) => r.state === 'needs_key' || (r.state === 'enabled' && r.last_test && !r.last_test.ok)).length))
      .catch(() => {});
    fetch('/api/health')
      .then((r) => r.json())
      .then((d: { ok?: boolean; nasReadOnly?: boolean }) => setHealth(`Agentic Filesystem · this server\n${d.ok === false ? 'A health check failed' : d.nasReadOnly ? 'Healthy · read-only mounts checked' : 'Healthy'}`))
      .catch(() => setHealth('Agentic Filesystem · this server'));
  }, [section]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = (e.target instanceof Element ? e.target : document.body) as HTMLElement;
      if (e.key === 'Escape' && !t.closest('input, textarea, select, [role=dialog], .menu') && !document.querySelector('.ui-sheet, .ui-dialog, .s2-drawer')) back();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return (
    <nav className="v2-side settings" aria-label="Settings sections">
      <button className="v2-nav back" onClick={back}>
        <Icon name="back" size={18} />
        <span className="nm">Back to the app</span>
        <Kbd>esc</Kbd>
      </button>
      <h1 className="v2-side-title">Settings</h1>
      <div className="v2-side-scroll">
        {SETTINGS_SECTIONS.map((s) => (
          <button key={s.key} className={'v2-nav' + (s.key === section ? ' on' : '')} aria-current={s.key === section ? 'page' : undefined} onClick={() => go({ view: 'settings', section: s.key }, { replace: true })}>
            <NavIcon name={s.icon} on={s.key === section} />
            <span className="nm">{s.title}</span>
            {s.key === 'connections' && badge > 0 && <CountBadge n={badge} tone="soft" label={`${badge} to set up`} />}
          </button>
        ))}
      </div>
      <div className="v2-side-foot">{health && <p className="v2-side-card">{health}</p>}</div>
    </nav>
  );
}
