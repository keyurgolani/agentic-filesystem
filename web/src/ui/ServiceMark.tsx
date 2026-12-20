// A service's mark in Settings -> Connections (Lagoon 2, COMPONENTS §18): the Simple Icons mark (CC0) in white on a
// tile tinted with the service's hue, or a letter monogram when there is no mark. Marks identify the service only.
import { SERVICE_MARKS } from './servicemarks.gen';

/** A stable hue for a name without a mark (so the same service always gets the same tile). */
function hueFor(name: string) {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
}
function monogram(title: string) {
  const words = title.replace(/[^A-Za-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
  if (!words.length) return '?';
  if (words.length === 1) return words[0].slice(0, 2).replace(/^(.)(.)/, (_, a, b) => a.toUpperCase() + b.toLowerCase());
  return (words[0][0] + words[1][0]).toUpperCase();
}

export function ServiceMark({ kind, title, size = 34 }: { kind: string; title: string; size?: number }) {
  const mark = SERVICE_MARKS[kind];
  const hue = mark ? mark.hue : hueFor(kind);
  const bg =
    hue == null
      ? 'linear-gradient(160deg, oklch(0.5 0.015 220), oklch(0.36 0.015 220))'
      : `linear-gradient(160deg, oklch(0.7 0.13 ${hue}), oklch(0.53 0.14 ${hue}))`;
  return (
    <span className="ui-svc" style={{ width: size, height: size, borderRadius: Math.round(size * 0.28), background: bg }} aria-hidden="true">
      {mark ? (
        <svg width={Math.round(size * 0.52)} height={Math.round(size * 0.52)} viewBox="0 0 24 24" fill="white">
          <path d={mark.d} />
        </svg>
      ) : (
        <span style={{ fontSize: size >= 30 ? 14 : 11 }}>{monogram(title)}</span>
      )}
    </span>
  );
}
