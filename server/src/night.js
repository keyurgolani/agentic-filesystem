// Deep work runs at night (Claude-first wave 4, WP-C12b; CLAUDE-ENGINE.md §5.1): a Deep organization's tasks are offered
// only inside the night window and never in the windows the host is busy (the 02:00 system update by default, and the
// index's nightly crawl at index.crawl_time), with two runs at a time instead of one. Quick and Thorough run any time.
//   window(now, opt) -> { open, why, next }     next: when the window opens again (ms), why: the plain reason it is shut
// Times are the server's local clock, "HH:MM"; a window may cross midnight ("22:00"-"07:00").
const mins = (s) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '').trim());
  return m ? (Number(m[1]) % 24) * 60 + (Number(m[2]) % 60) : null;
};
const inside = (t, a, b) => (a <= b ? t >= a && t < b : t >= a || t < b);

/** "01:45-02:45, 03:20-04:20" -> [[105, 165], [200, 260]] */
export function parseRanges(s) {
  return String(s || '').split(',').map((r) => r.trim().split('-').map(mins)).filter((r) => r.length === 2 && r[0] != null && r[1] != null);
}

/** The window the crawl needs: from 10 minutes before index.crawl_time to 50 minutes after (a full crawl of a big index). */
export function crawlRange(crawlTime) {
  const c = mins(crawlTime);
  if (c == null) return [];
  return [[(c - 10 + 1440) % 1440, (c + 50) % 1440]];
}

const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

export function window(nowMs, { start = '22:00', end = '07:00', avoid = '01:45-02:45', crawlTime = '03:30' } = {}) {
  const d = new Date(nowMs);
  const t = d.getHours() * 60 + d.getMinutes();
  const a = mins(start) ?? 22 * 60;
  const b = mins(end) ?? 7 * 60;
  const busy = [...parseRanges(avoid), ...crawlRange(crawlTime)];
  const label = `${hhmm(a)}–${hhmm(b)}${busy.length ? `, not ${busy.map(([x, y]) => `${hhmm(x)}–${hhmm(y)}`).join(' or ')}` : ''}`;
  // The next minute (from now) that is inside the night and outside every busy range.
  const ok = (m) => inside(m, a, b) && !busy.some(([x, y]) => inside(m, x, y));
  if (ok(t)) return { open: true, why: null, label };
  let k = 1;
  while (k < 1440 && !ok((t + k) % 1440)) k++;
  const next = nowMs + k * 60_000 - d.getSeconds() * 1000;
  const at = new Date(next);
  const busyNow = inside(t, a, b);
  return {
    open: false, next, label,
    why: `${busyNow ? 'waits while the host is busy (the nightly update or the index crawl)' : 'Deep work runs at night'} (${label}): next at ${at.getHours()}:${String(at.getMinutes()).padStart(2, '0')}`,
  };
}
