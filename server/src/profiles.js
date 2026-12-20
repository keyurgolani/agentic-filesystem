// The library profile (Claude-first wave 2, WP-C6; CLAUDE-ENGINE.md §2b): what an agent learned about a library from the
// samples it looked at, and the people and entities it found, kept for the whole library (the next organization starts
// already knowing who is who and which bank is which).
//
//   check      schemas/profile.v1.json, then every citation: a claim must cite evidence the agent was given in this
//              organization (an item of its batches or ledger, a contact sheet it was shown, a batch, a folder of its
//              map, a cluster or stratum of its frame, one of the owner's answers or notes). Uncited claims and unknown
//              evidence are refused with every reason; nothing is kept.
//   confirm    people and entities an agent proposes stay confirm: true until the owner agrees (never used to name a
//              folder before then); the owner's confirmations and removals come back into every later profile
//   store      library_profiles (versioned per organization), library_people, library_entities
//   correct    the owner confirms, renames or removes a person, entity or project: a new revision by the owner
import crypto from 'node:crypto';
import { validate } from './schema.js';

const EVIDENCE_RE = /^([a-z_]+):(.+)$/;
const ITEM_KINDS = new Set(['doc', 'item', 'img', 'photo', 'file', 'snippet']);
const norm = (s) => String(s ?? '').toLowerCase().replace(/\(.*?\)/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Every claim's citations: [{at, refs}] (sensitive zones cite a folder node). */
export function claimsOf(p) {
  const out = [];
  const add = (at, refs) => out.push({ at, refs: Array.isArray(refs) ? refs : [] });
  (p.people ?? []).forEach((x, i) => add(`people/${i} (${x.label})`, x.evidence));
  (p.entities ?? []).forEach((x, i) => add(`entities/${i} (${x.name})`, x.evidence));
  (p.projects ?? []).forEach((x, i) => add(`projects/${i} (${x.name})`, x.evidence));
  (p.events_named ?? []).forEach((x, i) => add(`events_named/${i} (${x.name})`, x.evidence));
  (p.observations ?? []).forEach((x, i) => add(`observations/${i}`, x.evidence));
  (p.patterns ?? []).forEach((x, i) => x.evidence && add(`patterns/${i} (${x.id})`, x.evidence));
  (p.sensitive_zones ?? []).forEach((x, i) => add(`sensitive_zones/${i}`, [`folder:${x.node}`]));
  return out;
}

/**
 * The refusals for a profile ([] = accepted): the schema, then each citation against what the organization has.
 * known: {items:Set<number>, sheets:Set<number>, batches:Map<id,n>, nodes:Set, clusters:Set, answers:Set, notes:Set}.
 */
export function refusals(profile, known) {
  const errs = validate('profile.v1.json', profile).map((e) => ({ code: 'schema', message: e }));
  if (errs.length) return errs;
  const out = [];
  for (const c of claimsOf(profile)) {
    if (!c.refs.length) out.push({ code: 'uncited', message: `${c.at}: no evidence (every claim cites what it was seen in)` });
    for (const ref of c.refs) {
      const why = checkRef(ref, known);
      if (why) out.push({ code: 'evidence', message: `${c.at}: ${ref}: ${why}` });
    }
  }
  return out.slice(0, 60);
}
function checkRef(ref, k) {
  const m = EVIDENCE_RE.exec(String(ref));
  if (!m) return 'not kind:value';
  const [, kind, v] = m;
  if (ITEM_KINDS.has(kind)) {
    const id = /^#?(\d{1,12})$/.exec(v);
    const b = /^(b[0-9a-f]{10})#(\d+)$/.exec(v);
    if (b) return k.batches.has(b[1]) && Number(b[2]) >= 1 && Number(b[2]) <= k.batches.get(b[1]) ? null : 'not an item of this organization\'s batches';
    if (!id) return 'an item is #<id> or <batch>#<n>';
    return k.items.has(Number(id[1])) ? null : 'this organization never gave the agent that item (sample it first: afs sample)';
  }
  if (kind === 'sheet') {
    const s = /^(\d{1,3}|b[0-9a-f]{10}(?:-\d{1,3})?)#(\d{1,4})$/.exec(v);
    if (!s) return 'a sheet tile is sheet:<n>#<tile> or sheet:<batch>#<tile>';
    if (/^b/.test(s[1])) {
      const bid = s[1].slice(0, 11);
      return k.sheetBatches.has(bid) ? null : 'no contact sheet of that batch was shown to the agent';
    }
    return k.sheets.has(Number(s[1])) ? null : 'no such contact sheet was shown to the agent here';
  }
  if (kind === 'batch') {
    const b = /^(b[0-9a-f]{10})(?:#(\d+))?$/.exec(v);
    if (!b) return 'a batch is batch:<b…>[#n]';
    if (!k.batches.has(b[1])) return 'not a batch of this organization';
    return b[2] && Number(b[2]) > k.batches.get(b[1]) ? 'the batch has fewer items' : null;
  }
  if (kind === 'folder' || kind === 'node') return /^n[0-9a-f]{10}$/.test(v) && k.nodes.has(v) ? null : 'not a folder of this organization\'s map (afs org map lists node ids)';
  if (kind === 'cluster' || kind === 'stratum') return k.clusters.has(v) ? null : 'not a cluster or stratum of this organization\'s frame (afs org frame)';
  if (kind === 'answer') return k.answers.has(v) ? null : 'not one of the owner\'s answers here';
  if (kind === 'note') return k.notes.has(v) ? null : 'not one of the owner\'s notes here';
  if (kind === 'face') return 'face clusters come with a later wave: cite the photos (img:#id or sheet tiles)';
  return `unknown evidence kind ${kind}`;
}

/** The references a profile cites, grouped for the worker's check. */
export function citedRefs(p) {
  const ids = new Set();
  const nodes = new Set();
  const batches = new Set();
  const clusters = new Set();
  for (const c of claimsOf(p)) {
    for (const ref of c.refs) {
      const m = EVIDENCE_RE.exec(String(ref));
      if (!m) continue;
      const [, kind, v] = m;
      if (ITEM_KINDS.has(kind)) {
        const id = /^#?(\d{1,12})$/.exec(v);
        if (id) ids.add(Number(id[1]));
        const b = /^(b[0-9a-f]{10})#/.exec(v);
        if (b) batches.add(b[1]);
      } else if (kind === 'batch' || kind === 'sheet') {
        const b = /^(b[0-9a-f]{10})/.exec(v);
        if (b) batches.add(b[1]);
      } else if (kind === 'folder' || kind === 'node') nodes.add(v);
      else if (kind === 'cluster' || kind === 'stratum') clusters.add(v);
    }
  }
  return { ids: [...ids], nodes: [...nodes], batches: [...batches], clusters: [...clusters] };
}

export function createProfiles(conn, { now = () => Date.now() } = {}) {
  const q = {
    latest: conn.prepare('SELECT * FROM library_profiles WHERE org = ? ORDER BY rev DESC LIMIT 1'),
    revs: conn.prepare('SELECT rev, author, task, model, at FROM library_profiles WHERE org = ? ORDER BY rev'),
    ins: conn.prepare('INSERT INTO library_profiles (org, rev, json, author, task, model, at) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    people: conn.prepare('SELECT * FROM library_people ORDER BY label'),
    person: conn.prepare('SELECT * FROM library_people WHERE id = ?'),
    putPerson: conn.prepare(`INSERT INTO library_people (id, label, role, confirmed, removed, source, orgs, evidence, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET label = excluded.label, role = excluded.role, confirmed = excluded.confirmed, removed = excluded.removed, source = excluded.source,
        orgs = excluded.orgs, evidence = excluded.evidence, updated_at = excluded.updated_at`),
    entities: conn.prepare('SELECT * FROM library_entities ORDER BY name'),
    entity: conn.prepare('SELECT * FROM library_entities WHERE id = ?'),
    putEntity: conn.prepare(`INSERT INTO library_entities (id, type, name, aliases, domain, confirmed, removed, source, orgs, items, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET type = excluded.type, name = excluded.name, aliases = excluded.aliases, domain = excluded.domain, confirmed = excluded.confirmed,
        removed = excluded.removed, source = excluded.source, orgs = excluded.orgs, items = excluded.items, updated_at = excluded.updated_at`),
  };
  const rowP = (r) => ({ id: r.id, label: r.label, role: r.role ?? null, confirmed: !!r.confirmed, removed: !!r.removed, source: r.source, orgs: JSON.parse(r.orgs), evidence: JSON.parse(r.evidence) });
  const rowE = (r) => ({ id: r.id, type: r.type, name: r.name, aliases: JSON.parse(r.aliases), domain: r.domain ?? null, confirmed: !!r.confirmed, removed: !!r.removed, source: r.source, orgs: JSON.parse(r.orgs), items: r.items ?? null });
  const library = () => ({ people: q.people.all().map(rowP), entities: q.entities.all().map(rowE) });
  function latest(org) {
    const r = q.latest.get(org);
    return r ? { rev: r.rev, profile: JSON.parse(r.json), author: r.author, task: r.task ?? null, model: r.model ? JSON.parse(r.model) : null, at: r.at } : null;
  }
  const revisions = (org) => q.revs.all(org).map((r) => ({ ...r, model: r.model ? JSON.parse(r.model) : null }));

  /** The library's people and entities applied to a profile an agent wrote: the owner's word wins (confirmed, removed). */
  function merge(org, profile) {
    const p = structuredClone(profile);
    const lib = library();
    const dropped = [];
    const byLabel = new Map(lib.people.map((x) => [norm(x.label), x]));
    p.people = (p.people ?? []).filter((x) => {
      const known = byLabel.get(norm(x.label));
      if (known?.removed) return dropped.push(`person ${x.label} (you removed them)`), false;
      if (x.source !== 'owner') x.confirm = !known?.confirmed;
      return true;
    });
    const byId = new Map(lib.entities.map((x) => [x.id, x]));
    const byName = new Map(lib.entities.flatMap((x) => [x.name, ...x.aliases].map((n) => [norm(n), x])));
    p.entities = (p.entities ?? []).filter((x) => {
      const known = byId.get(x.id) ?? byName.get(norm(x.name)) ?? (x.aliases ?? []).map((a) => byName.get(norm(a))).find(Boolean);
      if (known?.removed) return dropped.push(`entity ${x.name} (you removed it)`), false;
      x.confirm = !known?.confirmed;
      return true;
    });
    return { profile: p, dropped };
  }
  /** Keep a new revision and fold its people and entities into the library-wide store. */
  function store(org, profile, { author, task = null, model = null }) {
    const cur = q.latest.get(org);
    const rev = (cur?.rev ?? 0) + 1;
    const t = now();
    conn.exec('BEGIN');
    try {
      q.ins.run(org, rev, JSON.stringify(profile), author, task, model ? JSON.stringify(model) : null, t);
      const lib = library();
      const byLabel = new Map(lib.people.map((x) => [norm(x.label), x]));
      for (const x of profile.people ?? []) {
        const known = byLabel.get(norm(x.label));
        const id = known?.id ?? 'lp' + crypto.randomBytes(5).toString('hex');
        const orgs = [...new Set([...(known?.orgs ?? []), org])].slice(-50);
        const ev = [...new Set([...(known?.evidence ?? []), ...(x.evidence ?? []).map((e) => `${org}:${e}`)])].slice(-40);
        q.putPerson.run(id, known?.label ?? x.label, known?.role ?? x.role ?? null, known?.confirmed || x.source === 'owner' ? 1 : 0, 0, known?.source ?? x.source ?? 'agent', JSON.stringify(orgs), JSON.stringify(ev), known ? t : t, t);
      }
      const byId = new Map(lib.entities.map((x) => [x.id, x]));
      for (const x of profile.entities ?? []) {
        const known = byId.get(x.id);
        const aliases = [...new Set([...(known?.aliases ?? []), ...(x.aliases ?? [])])].slice(0, 40);
        const orgs = [...new Set([...(known?.orgs ?? []), org])].slice(-50);
        q.putEntity.run(x.id, known?.type ?? x.type, known?.name ?? x.name, JSON.stringify(aliases), known?.domain ?? x.domain ?? null, known?.confirmed ? 1 : 0, 0, known?.source ?? 'agent',
          JSON.stringify(orgs), x.items ?? known?.items ?? null, t, t);
      }
      conn.exec('COMMIT');
    } catch (e) {
      conn.exec('ROLLBACK');
      throw e;
    }
    return rev;
  }
  /** The owner corrects a person, an entity or a project: a new revision by the owner, and the library-wide store. */
  function correct(org, { target, id, action, label, role, into }) {
    const cur = latest(org);
    if (!cur) throw Object.assign(new Error('no profile yet'), { status: 404 });
    const p = structuredClone(cur.profile);
    const list = target === 'person' ? (p.people ??= []) : target === 'entity' ? (p.entities ??= []) : (p.projects ??= []);
    const i = list.findIndex((x) => x.id === id);
    if (i < 0) throw Object.assign(new Error(`${target} ${id} is not in the profile`), { status: 404 });
    const x = list[i];
    const t = now();
    if (target === 'person') {
      const known = q.people.all().map(rowP).find((r) => norm(r.label) === norm(x.label));
      const lid = known?.id ?? 'lp' + crypto.randomBytes(5).toString('hex');
      if (action === 'remove') list.splice(i, 1);
      if (action === 'rename' && label) x.label = label;
      if (role != null) x.role = role || undefined;
      if (action !== 'remove') (x.confirm = false), (x.source = 'owner');
      q.putPerson.run(lid, action === 'rename' && label ? label : known?.label ?? x.label, role ?? known?.role ?? x.role ?? null, action === 'remove' ? 0 : 1, action === 'remove' ? 1 : 0, 'owner',
        JSON.stringify([...new Set([...(known?.orgs ?? []), org])]), JSON.stringify(known?.evidence ?? []), t, t);
    } else if (target === 'entity' && action === 'merge') {
      // The same entity under two names (WP-C10's question): this one's name and aliases join the other, which the owner
      // so confirms; this one is removed (also from the library, so the next organization knows they are one).
      const j = list.findIndex((y) => y.id === into);
      if (j < 0 || j === i) throw Object.assign(new Error(`entity ${into} is not another entity of the profile`), { status: 400 });
      const y = list[j];
      y.aliases = [...new Set([...(y.aliases ?? []), x.name, ...(x.aliases ?? [])])].slice(0, 40);
      y.confirm = false;
      if (x.items) y.items = (y.items ?? 0) + x.items;
      list.splice(i, 1);
      const ky = q.entity.get(y.id);
      const k = ky ? rowE(ky) : null;
      q.putEntity.run(y.id, k?.type ?? y.type, k?.name ?? y.name, JSON.stringify([...new Set([...(k?.aliases ?? []), ...y.aliases])].slice(0, 40)), k?.domain ?? y.domain ?? null, 1, 0, 'owner',
        JSON.stringify([...new Set([...(k?.orgs ?? []), org])]), y.items ?? null, t, t);
      const kx = q.entity.get(x.id);
      const xx = kx ? rowE(kx) : null;
      q.putEntity.run(x.id, xx?.type ?? x.type, xx?.name ?? x.name, JSON.stringify(xx?.aliases ?? x.aliases ?? []), xx?.domain ?? x.domain ?? null, 0, 1, 'owner',
        JSON.stringify([...new Set([...(xx?.orgs ?? []), org])]), null, t, t);
    } else if (target === 'entity') {
      const known = q.entity.get(x.id);
      if (action === 'remove') list.splice(i, 1);
      if (action === 'rename' && label) x.name = label;
      if (action !== 'remove') x.confirm = false;
      const k = known ? rowE(known) : null;
      q.putEntity.run(x.id, k?.type ?? x.type, action === 'rename' && label ? label : k?.name ?? x.name, JSON.stringify([...new Set([...(k?.aliases ?? []), ...(x.aliases ?? []), ...(action === 'rename' && k ? [k.name] : [])])].slice(0, 40)),
        k?.domain ?? x.domain ?? null, action === 'remove' ? 0 : 1, action === 'remove' ? 1 : 0, 'owner', JSON.stringify([...new Set([...(k?.orgs ?? []), org])]), k?.items ?? x.items ?? null, t, t);
    } else {
      if (action === 'remove') list.splice(i, 1);
      if (action === 'rename' && label) x.name = label;
    }
    const rev = (cur.rev ?? 0) + 1;
    q.ins.run(org, rev, JSON.stringify(p), 'owner', null, null, t);
    return latest(org);
  }
  return { latest, revisions, library, merge, store, correct };
}
