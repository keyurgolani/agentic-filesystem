// Home and first run (WP-H1, PRODUCT.md §11, mockups 01 and 02): what Home shows besides the organizations and
// Activity (which the page reads from their own endpoints): the first-run checklist, "Where should we start?" from
// the quick scan, Worth a look (the nightly sweep's suggestion notes), the places with their space by kind, and what
// is protected. Read-only; nothing here starts anything.

const fmtN = (n) => Number(n).toLocaleString('en-US');
const gb = (b) => (b >= 1e12 ? `${(b / 1e12).toFixed(1)} TB` : b >= 1e9 ? `${(b / 1e9).toFixed(b >= 1e10 ? 0 : 1)} GB` : `${Math.max(1, Math.round(b / 1e6))} MB`);
const base = (p) => p.replace(/\/+$/, '').split('/').pop() || p;
const within = (p, r) => p === r || p.startsWith(r.replace(/\/+$/, '') + '/');

/** "Where should we start?": the messiest likely folders, one for files and one for photos, each with why. */
export function suggestions(stats, { writable, owned, orgFolders }) {
  if (!stats?.folders?.length) return [];
  const ok = (f) => writable(f.path) && !owned.some((o) => within(f.path, o)) && !orgFolders.has(f.path) && f.files > 0;
  const folders = stats.folders.filter(ok);
  const photoish = (f) => f.images >= 40 && f.images / Math.max(1, f.files) >= 0.5;
  const files = folders
    .filter((f) => !photoish(f))
    .map((f) => ({ f, score: f.loose + f.dup_groups * 3 + f.installers * 2 + Math.min(f.subfolders, 30) * 0.2 }))
    .filter((x) => x.score >= 6)
    .sort((a, b) => b.score - a.score);
  const photos = folders
    .filter(photoish)
    .map((f) => ({ f, score: f.images }))
    .sort((a, b) => b.score - a.score);
  const out = [];
  if (files[0]) {
    const f = files[0].f;
    const bits = [];
    if (f.installers) bits.push('installers');
    if (f.dup_groups) bits.push('a few duplicates');
    if (f.docs > 3) bits.push('documents');
    if (f.images > 10) bits.push('some photos');
    out.push({
      folder: f.path, lens: 'files', title: `Tidy ${base(f.path)}`,
      why: `${fmtN(f.files)} items${f.bytes ? `, ${gb(f.bytes)}` : ''}.${bits.length ? ` Looks like ${bits.join(', ').replace(/, ([^,]*)$/, ' and $1')}.` : ''}`,
      chips: [f.dup_groups && { icon: 'copy', text: `${fmtN(f.dup_groups)} possible duplicate${f.dup_groups === 1 ? '' : 's'}` }, f.loose && { icon: 'file', text: `${fmtN(f.loose)} loose files` }, f.installers && { icon: 'box', text: `${f.installers} installers` }].filter(Boolean),
      stats: f,
    });
  }
  if (photos[0]) {
    const f = photos[0].f;
    out.push({
      folder: f.path, lens: 'photos', title: `Organize ${base(f.path)}`,
      why: `${fmtN(f.images)} photos${f.years ? (f.years[0] === f.years[1] ? ` from ${f.years[0]}` : ` from ${f.years[0]} to ${f.years[1]}`) : ''}. I can group them into trips and occasions, then by what’s in them.`,
      chips: [f.years && { icon: 'calendar', text: f.years[0] === f.years[1] ? String(f.years[0]) : `${f.years[0]}–${f.years[1]}` }, f.dup_groups && { icon: 'copy', text: `${fmtN(f.dup_groups)} possible copies` }].filter(Boolean),
      stats: f,
    });
  }
  return out;
}

export function buildHome({ stats, roots, writable, orgs, plans, integrations, protections, installs, catalog, welcomed, sweepNotes, favorites = [] }) {
  const allOrgs = orgs.list({ includeArchived: true, limit: 500 });
  const applied = plans.some((p) => ['applied', 'partial', 'undone'].includes(p.state));
  const firstRun = !welcomed && allOrgs.length === 0 && !applied;
  const owned = protections.owned.map((o) => o.host_path);
  // Other apps whose folders stay theirs: the protecting kinds (catalog value D) and the photo and document libraries.
  const apps = [...new Map(integrations.filter((i) => i.state !== 'ignored' && i.kind !== 'docker-mounts' && (i.value === 'D' || ['immich', 'paperless'].includes(i.kind)) && !/snapshot/.test(i.kind)).map((i) => [i.kind, { kind: i.kind, title: i.title ?? i.kind }])).values()];
  const ollama = integrations.find((i) => i.kind === 'ollama' && i.state !== 'ignored') ?? null;
  // The photo model: installed (a receipt), on its way (approved, installing), or not yet (Install).
  const photoModels = catalog.filter((c) => c.kind === 'model' && (c.unlocks ?? []).some((u) => /embed\.image|photo/.test(u)) && c.recommend !== false);
  const model = photoModels[0] ?? null;
  const modelInstall = model ? installs.find((r) => r.entry_id === model.id) ?? null : null;
  const places = roots.map((r) => ({
    path: r.path, name: r.name, used: r.used ?? r.totalSize ?? null, total: r.total ?? null, writable: !!r.writable,
    by_kind: stats?.places?.[r.path] ?? null,
  }));
  return {
    first_run: firstRun,
    checklist: {
      places: { done: true, count: roots.length, writable: roots.filter((r) => r.writable).map((r) => r.name), read_only: roots.filter((r) => !r.writable).map((r) => r.name) },
      apps: { done: true, apps: apps.slice(0, 8), more: Math.max(0, apps.length - 8), folders: owned.length },
      photos: model
        ? {
            done: modelInstall?.state === 'done', entry_id: model.id, title: model.title, size: model.size, licence: model.licence, install_id: modelInstall?.id ?? null,
            // An approval handed to an installer is on its way; one approved earlier waits for Install now.
            state: modelInstall?.state === 'approved' && modelInstall.result?.handoff ? 'installing' : modelInstall?.state ?? 'missing',
          }
        : { done: true, state: 'none' },
      naming: ollama ? { done: ollama.state === 'enabled', integration_id: ollama.id, state: ollama.state, title: ollama.title ?? 'Ollama' } : { done: false, state: 'missing' },
    },
    suggestions: suggestions(stats, { writable, owned, orgFolders: new Set(allOrgs.filter((o) => o.state !== 'archived').flatMap((o) => o.scope.folders)) }),
    worth_a_look: sweepNotes.slice(0, 5).map((a) => ({ id: a.id, path: a.path, title: a.title, body: (a.body ?? '').slice(0, 300), author: a.author, at: a.updated_at })),
    places,
    protection: { folders: owned.length, apps: apps.length, names: apps.map((a) => a.title).slice(0, 6) },
    stats_ready: !!stats,
    favorites_checked: favorites.length,
  };
}
