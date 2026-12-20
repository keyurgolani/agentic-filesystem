// The sidebar's Organizers list: every recent Photos job and Files organizer run with one truthful status
// (running, needs you, done, failed) from GET /api/v1/organizers. It follows plan, question and photo events and
// polls every 2 s while something runs (15 s otherwise), whichever organizer is on screen.
import { useSyncExternalStore } from 'react';
import { photoEvents, planEvents, questionEvents, subscribeMain, getState as getMain } from '../store';

export type OrgStatus = 'running' | 'needs_you' | 'done' | 'failed';
export interface OrganizerRow {
  kind: 'photos' | 'files';
  id: number;
  folder: string;
  status: OrgStatus;
  detail: string;
  updated_at: number;
  plan: { id: string; state: string; thread_id: number | null } | null;
}

let rows: OrganizerRow[] = [];
let loaded = false;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
export const getOrganizers = () => rows;
export function useOrganizers(): { rows: OrganizerRow[]; loaded: boolean } {
  const r = useSyncExternalStore(
    (l) => (listeners.add(l), () => listeners.delete(l)),
    () => rows,
  );
  return { rows: r, loaded };
}

let timer: ReturnType<typeof setTimeout> | undefined;
let inflight = false;
let again = false;

export async function refreshOrganizers() {
  if (inflight) {
    again = true;
    return;
  }
  inflight = true;
  clearTimeout(timer);
  try {
    const r = await fetch('/api/v1/organizers');
    if (r.ok) {
      const d = (await r.json()) as { organizers: OrganizerRow[] };
      rows = d.organizers ?? [];
      loaded = true;
      emit();
    }
  } catch {
    /* the worker may be restarting: try again later */
  } finally {
    inflight = false;
  }
  if (again) {
    again = false;
    return void refreshOrganizers();
  }
  const busy = rows.some((x) => x.status === 'running');
  timer = setTimeout(() => void refreshOrganizers(), busy ? 2000 : 15000);
}

let soon: ReturnType<typeof setTimeout> | undefined;
/** Refresh shortly (several events in a row make one request). */
export function nudgeOrganizers(ms = 400) {
  clearTimeout(soon);
  soon = setTimeout(() => void refreshOrganizers(), ms);
}

let started = false;
export function startOrganizers() {
  if (started) return;
  started = true;
  void refreshOrganizers();
  planEvents.add(() => nudgeOrganizers());
  questionEvents.add(() => nudgeOrganizers());
  photoEvents.add(() => nudgeOrganizers());
  // A reconnect (the server restarted) or a change of view: look again.
  let wasConnected = getMain().connected;
  let feature = getMain().feature;
  subscribeMain(() => {
    const m = getMain();
    if (m.connected && !wasConnected) nudgeOrganizers(100);
    if (m.feature !== feature) nudgeOrganizers(100);
    wasConnected = m.connected;
    feature = m.feature;
  });
}
