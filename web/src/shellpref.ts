// Which design to show: the server setting ui.shell (v2 by default since redesign wave 4; v1 stays one release as
// the fallback: Settings -> General -> Design, or the palette's "Switch back to the previous design").
// The last value is cached in this browser so the right shell paints first; the server's answer wins.
import { useSyncExternalStore } from 'react';
import { lsGet, lsSet } from './util';

export type Shell = 'v1' | 'v2';
let shell: Shell = lsGet<Shell>('afs.shell', 'v2') === 'v1' ? 'v1' : 'v2';
let known = false;
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());

function apply(v: unknown) {
  const next: Shell = v === 'v1' ? 'v1' : 'v2';
  known = true;
  lsSet('afs.shell', next);
  if (next !== shell) {
    shell = next;
    emit();
  }
}

/** Ask the server (after sign-in, and when the setting changes anywhere). */
export async function refreshShell() {
  try {
    const r = await fetch('/api/v1/settings');
    if (!r.ok) return;
    const d = (await r.json()) as { settings: { key: string; value: unknown }[] };
    apply(d.settings.find((x) => x.key === 'ui.shell')?.value);
  } catch {
    /* offline: keep the cached choice */
  }
}

/** Switch the design for everyone on this server (the click is the admin's). */
export async function setShell(v: Shell): Promise<string | null> {
  try {
    const r = await fetch('/api/v1/settings/ui.shell', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value: v }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) return d.error || `HTTP ${r.status}`;
    apply(d.setting?.value ?? v);
    return null;
  } catch {
    return 'Could not reach the server';
  }
}

export const shellKnown = () => known;
const subscribe = (f: () => void) => {
  subs.add(f);
  return () => subs.delete(f);
};
export function useShell(): Shell {
  return useSyncExternalStore(subscribe, () => shell);
}

// ------------------------------------------------------------------ density (Settings -> General -> Density)
// Comfortable (34 px rows) by default; Compact (28 px). Set on <html> as data-density, cached in this browser and read
// by the first-paint script in index.html so the right row height paints first. Touch sizes come from phone.css.
export type Density = 'comfortable' | 'compact';
let density: Density = lsGet<Density>('afs.density', 'comfortable') === 'compact' ? 'compact' : 'comfortable';
const dsubs = new Set<() => void>();
function applyDensity() {
  if (typeof document === 'undefined') return;
  if (density === 'compact') document.documentElement.dataset.density = 'compact';
  else delete document.documentElement.dataset.density;
}
applyDensity();
export function setDensity(d: Density) {
  density = d;
  lsSet('afs.density', d);
  applyDensity();
  dsubs.forEach((f) => f());
}
export function useDensity(): Density {
  return useSyncExternalStore(
    (f) => {
      dsubs.add(f);
      return () => dsubs.delete(f);
    },
    () => density,
  );
}
