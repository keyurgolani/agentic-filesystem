// A tiny spring engine for scenes with many moving items (the Propose photo flight, Apply's folders
// filling up), where hundreds of React-managed animations would be too heavy (MOTION.md §7). It drives
// transforms directly in one requestAnimationFrame loop with the same presets as motion.ts.
// Physics: a damped harmonic oscillator, semi-implicit Euler in 240 Hz sub-steps; interruptible (a new
// target keeps the current position and velocity).

export interface SpringParams {
  stiffness: number;
  damping: number;
  mass: number;
}
export type PresetName = 'snappy' | 'gentle' | 'bouncy' | 'flight' | 'rubber';

export const PRESETS: Record<PresetName, SpringParams> = {
  snappy: { stiffness: 520, damping: 40, mass: 1 }, // ζ ≈ 0.88, ~220 ms: buttons, menus, toasts, counts
  gentle: { stiffness: 170, damping: 26, mass: 1 }, // ζ ≈ 1.0, ~450 ms: panels, sheets, stage changes
  bouncy: { stiffness: 380, damping: 18, mass: 1 }, // ζ ≈ 0.46, one overshoot: check pops, a drop landing
  flight: { stiffness: 210, damping: 22, mass: 1 }, // ζ ≈ 0.76, ~360 ms: items travelling across the screen
  rubber: { stiffness: 600, damping: 30, mass: 1 }, // ζ ≈ 0.61, rubber-banding back to rest
};

/** Damping ratio ζ = c / (2·√(k·m)). */
export const dampingRatio = (p: SpringParams) => p.damping / (2 * Math.sqrt(p.stiffness * p.mass));

export class Spring {
  x: number;
  v = 0;
  target: number;
  p: SpringParams;
  constructor(value: number, preset: PresetName | SpringParams = 'gentle') {
    this.x = value;
    this.target = value;
    this.p = typeof preset === 'string' ? PRESETS[preset] : preset;
  }
  /** Retarget from the current position and velocity. */
  to(target: number, preset?: PresetName | SpringParams) {
    if (preset) this.p = typeof preset === 'string' ? PRESETS[preset] : preset;
    this.target = target;
    return this;
  }
  /** Jump (no motion). */
  set(x: number) {
    this.x = x;
    this.v = 0;
    this.target = x;
    return this;
  }
  kick(v: number) {
    this.v += v;
    return this;
  }
  step(dt: number) {
    const n = Math.max(1, Math.ceil(dt * 240));
    const h = dt / n;
    const { stiffness: k, damping: c, mass: m } = this.p;
    for (let i = 0; i < n; i++) {
      const a = (-k * (this.x - this.target) - c * this.v) / m;
      this.v += a * h;
      this.x += this.v * h;
    }
    if (this.rest) {
      this.x = this.target;
      this.v = 0;
    }
  }
  get rest() {
    return Math.abs(this.v) < 0.01 && Math.abs(this.x - this.target) < 0.01;
  }
}

/**
 * A loop that steps a set of springs and calls `render` each frame until they all rest. `reduced` (reduced
 * motion) jumps every spring to its target and renders once. `finish()` skips to the end (any input during a
 * long "show the result" animation).
 */
export function animate(springs: Spring[], render: () => void, opts: { reduced?: boolean } = {}) {
  let raf = 0;
  let last = 0;
  const finish = () => {
    cancelAnimationFrame(raf);
    for (const s of springs) s.set(s.target);
    render();
  };
  if (opts.reduced || typeof requestAnimationFrame !== 'function') {
    finish();
    return { finish, stop: () => {} };
  }
  const tick = (now: number) => {
    const dt = last ? Math.min(0.05, (now - last) / 1000) : 1 / 60;
    last = now;
    for (const s of springs) s.step(dt);
    render();
    if (!springs.every((s) => s.rest)) raf = requestAnimationFrame(tick);
  };
  raf = requestAnimationFrame(tick);
  return { finish, stop: () => cancelAnimationFrame(raf) };
}

/** Settle time (ms) of a preset from rest to within 0.5 % of a unit step: used by the tests and the docs. */
export function settleMs(preset: PresetName | SpringParams, tol = 0.005) {
  const s = new Spring(0, preset).to(1);
  let t = 0;
  let lastOut = 0;
  for (let i = 0; i < 2400; i++) {
    s.step(1 / 240);
    t += 1000 / 240;
    if (Math.abs(s.x - 1) > tol) lastOut = t;
  }
  return Math.round(lastOut);
}
