// Choices per use (Settings -> AI & Tools; docs/integrations.md, "Choices for every capability"): what the app can do
// (manifests/integrations.json `uses`), every way to do it (built in, on your network, in the cloud, planned), which
// one serves it now, and the admin's "Use this".
//
// Rules that never bend:
// - Choosing sets providers.<cap> for the use's capabilities. A cloud connection is used for a use only when the admin
//   chose it for that use here, with an explicit confirmation (`cloud: true`); that adds the use's capabilities to
//   providers.cloud_allowed. Choosing anything else takes them out again.
// - The worker still never sends a sensitive item to a cloud service, and never picks a cloud one over a local one by
//   itself (providers/registry.py, providers/gate.py). Nothing here returns a key.
import { USES, CATALOG, capsOf } from './integrations.js';

export class ChoiceError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

const NEEDS = {
  none: 'Nothing: it runs on this machine',
  address: 'The address of your server',
  key: 'An API key',
  key_address: 'An API key and your resource\'s address',
  address_key: 'The address of your server (a key if it has one)',
};

/** In plain words, what setting a kind up asks for. */
export function needsOf(kind) {
  const k = CATALOG[kind];
  if (!k) return null;
  const auth = k.auth?.kind ?? 'none';
  const key = auth !== 'none' && !k.auth?.optional;
  if (k.where === 'cloud') return key ? (k.needs_address ? NEEDS.key_address : NEEDS.key) : 'Nothing: just turn it on';
  return auth !== 'none' ? (key ? 'The address of your server and its key' : NEEDS.address_key) : NEEDS.address;
}

const ROW_OPEN = ['found', 'enabled', 'needs_key', 'degraded', 'error'];
const cloudAllowed = (settings) => {
  try {
    return [...new Set(settings.get('providers.cloud_allowed') || [])];
  } catch {
    return [];
  }
};
const pinOf = (settings, cap) => {
  try {
    return settings.get(`providers.${cap}`) || 'auto';
  } catch {
    return 'auto';
  }
};

/** The view for Settings -> AI & Tools: each use with its choices grouped by where they run, its connections and what
 * serves it now (the worker's registry; null while the worker is away). */
export function view({ settings, rows, worker = null }) {
  const allowed = cloudAllowed(settings);
  let remote = false;
  try {
    remote = !!settings.get('providers.allow_remote');
  } catch {
    remote = false;
  }
  const caps = worker?.capabilities ?? null;
  return {
    allow_remote: remote,
    cloud_allowed: allowed,
    worker: !!caps,
    uses: USES.map((u) => {
      const pins = u.pin ?? [];
      const mine = rows.filter((r) => ROW_OPEN.includes(r.state) && capsOf(r.kind).some((c) => u.caps.includes(c)));
      const conn = (r) => ({
        id: r.id, kind: r.kind, title: r.title, where: CATALOG[r.kind]?.where ?? 'network', state: r.state, base_url: r.base_url,
        key_set: !!r.key?.set, models: r.models ?? {}, suggested_models: r.suggested_models ?? {}, last_test: r.last_test ?? null,
      });
      const choices = u.choices.map((ch) => {
        const k = ch.kind ? CATALOG[ch.kind] : null;
        return {
          ...ch,
          title: ch.title || k?.title || ch.id,
          needs: ch.where === 'builtin' ? NEEDS.none : ch.status === 'planned' ? null : needsOf(ch.kind),
          data_leaves: ch.where === 'builtin' ? 'Nothing' : (k?.data_leaves ?? null),
          docs_url: ch.docs_url ?? k?.docs_url ?? null,
          pricing: k?.pricing ?? null,
          licence: ch.licence ?? k?.licence ?? null,
          needs_address: !!k?.needs_address,
          content_notice: !!k?.content_notice,
          // For Set up: the key's fields (never a value), whether it may be left out, and a starting address.
          key_fields: k && (k.auth?.kind ?? 'none') !== 'none' ? (k.auth?.fields ?? ['api_key']) : [],
          key_optional: !!k?.auth?.optional,
          address: k?.defaults?.base_url ?? null,
          placeholder: k?.needs_address ? (k.hosts?.[0] ? `https://your-resource${k.hosts[0].replace(/^\*/, '')}${k.protocol === 'openai' ? '/openai/v1' : ''}` : null) : ch.port || k?.ports?.[0] ? `http://server.example.lan:${ch.port ?? k.ports[0]}` : null,
          suggested_models: { ...(k?.defaults?.models ?? {}), ...(ch.models ?? {}) },
          connected: ch.kind ? mine.filter((r) => r.kind === ch.kind).map((r) => r.id) : [],
          // A built-in choice is ready when the worker offers it (installed); null when that isn't known.
          available: ch.where === 'builtin' && caps ? u.caps.some((c) => (caps[c]?.offers ?? []).some((o) => o.provider === ch.provider && o.healthy !== false)) : null,
        };
      });
      const chosen = Object.fromEntries(u.caps.map((c) => [c, caps?.[c]?.chosen ? {
        provider: caps[c].chosen.provider, model: caps[c].chosen.model, local: caps[c].chosen.local !== false, where: caps[c].chosen.where ?? null,
      } : null]));
      return {
        id: u.id, title: u.title, what: u.what, caps: u.caps, pin: pins, mode: u.mode ?? (pins.length ? 'one' : 'all'), note: u.note ?? null,
        cloud_note: u.cloud_note ?? null,
        current: Object.fromEntries(pins.map((c) => [c, pinOf(settings, c)])),
        cloud: remote || (pins.length > 0 && pins.every((c) => allowed.includes(c))),
        chosen,
        connections: mine.map(conn),
        choices,
      };
    }),
  };
}

const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,159}$/;

/** "Use this": which settings change for {use, choice, model?, cloud?}. choice: 'auto', a built-in provider of the use,
 * or a connection's id. Returns [{key, value}] in the order they are set, plus what to log. */
export function plan({ settings, rows, body }) {
  const u = USES.find((x) => x.id === body?.use);
  if (!u) throw new ChoiceError(404, 'no such use');
  const pins = u.pin ?? [];
  if (!pins.length) throw new ChoiceError(400, `${u.title}: every connected choice is used, there is nothing to pick`);
  const choice = String(body.choice ?? '');
  const model = body.model == null || body.model === '' ? null : String(body.model);
  if (model && !MODEL_RE.test(model)) throw new ChoiceError(400, 'not a model name');
  let value;
  let cloud = false;
  let label;
  if (choice === 'auto') {
    value = 'auto';
    label = 'automatic';
  } else if (u.choices.some((c) => c.where === 'builtin' && c.status === 'ready' && c.provider === choice)) {
    value = choice;
    label = choice;
  } else {
    const r = rows.find((x) => x.id === choice);
    if (!r) throw new ChoiceError(404, 'no such connection');
    if (!capsOf(r.kind).some((c) => pins.includes(c))) throw new ChoiceError(400, `${r.title} does not offer ${u.title.toLowerCase()}`);
    if (!['enabled', 'degraded'].includes(r.state)) throw new ChoiceError(409, `turn ${r.title} on first`, { code: 'not_enabled' });
    cloud = CATALOG[r.kind]?.where === 'cloud';
    if (cloud && body.cloud !== true) {
      throw new ChoiceError(400, `${r.title} is a cloud service: confirm that it may serve ${u.title.toLowerCase()} (sensitive items never go to it)`, { code: 'cloud_ack' });
    }
    value = model ? `${r.id}/${model}` : r.id;
    label = r.id;
  }
  const allowed = new Set(cloudAllowed(settings));
  for (const c of pins) {
    if (cloud) allowed.add(c);
    else allowed.delete(c);
  }
  // The more restrictive change goes first, so a half-done change never lets more reach the cloud: to the cloud, the
  // choice before the allowance; away from it, the allowance is taken back before the choice moves.
  const pinsSet = pins.map((c) => ({ key: `providers.${c}`, value }));
  const allow = { key: 'providers.cloud_allowed', value: [...allowed].sort() };
  const changes = cloud ? [...pinsSet, allow] : [allow, ...pinsSet];
  return { use: u, changes, cloud, label, value };
}
