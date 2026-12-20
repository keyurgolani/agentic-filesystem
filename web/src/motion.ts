// Motion presets (MOTION.md §2) for Motion for React, and the reduced-motion switch.
// Components import presets from here, never raw numbers. Motion is used through LazyMotion and `m`:
// the initial bundle carries only the small `m` component; the domAnimation features load after first paint
// (MotionProvider), and domMax (layout and drag) loads only where a screen needs it (loadDomMax).
import { createElement, useSyncExternalStore, type ReactNode } from 'react';
import { LazyMotion, MotionConfig, type Transition } from 'motion/react';
import { PRESETS, type PresetName } from './springs';

export type MotionPref = 'system' | 'reduced' | 'full';

const spring = (p: PresetName): Transition => ({ type: 'spring', stiffness: PRESETS[p].stiffness, damping: PRESETS[p].damping, mass: PRESETS[p].mass });

/** Spring transitions, by purpose. */
export const snappy = spring('snappy'); // buttons, menus, toasts, hover lifts, counts
export const gentle = spring('gentle'); // panels, sheets, drawers, stage changes, layout
export const bouncy = spring('bouncy'); // check pops, a drop target receiving, a badge appearing
export const flight = spring('flight'); // items travelling across the screen
export const rubber = spring('rubber'); // rubber-banding back after an incomplete swipe or an invalid drop
/** The reduced-motion replacement for any of them: a 120 ms fade. */
export const fade: Transition = { duration: 0.12, ease: 'linear' };
export const presets = { snappy, gentle, bouncy, flight, rubber, fade };

// ------------------------------------------------------------------ the user's choice (Settings -> General -> Motion)

const KEY = 'afs.motion';
const mq = typeof window !== 'undefined' ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
let pref: MotionPref = (() => {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'reduced' || v === 'full' ? v : 'system';
  } catch {
    return 'system';
  }
})();
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());
mq?.addEventListener('change', emit);

function applyAttr() {
  if (typeof document === 'undefined') return;
  if (pref === 'system') delete document.documentElement.dataset.motion;
  else document.documentElement.dataset.motion = pref;
}
applyAttr();

export function setMotionPref(p: MotionPref) {
  pref = p;
  try {
    if (p === 'system') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, p);
  } catch {
    /* private window: this session only */
  }
  applyAttr();
  emit();
}
export const getMotionPref = () => pref;
/** True when motion should be reduced: the user's choice, else the OS setting. */
export const isReduced = () => (pref === 'reduced' ? true : pref === 'full' ? false : !!mq?.matches);

const subscribe = (f: () => void) => {
  subs.add(f);
  return () => subs.delete(f);
};
export function useMotionPref(): MotionPref {
  return useSyncExternalStore(subscribe, () => pref);
}
/** Reduced motion, following Settings and the OS (re-renders on change). */
export function useReduced(): boolean {
  return useSyncExternalStore(subscribe, isReduced);
}
/** A preset, or the 120 ms fade when motion is reduced. */
export function useTransition(t: Transition): Transition {
  return useReduced() ? fade : t;
}

// ------------------------------------------------------------------ provider

const loadDomAnimation = () => import('./motion-features').then((m) => m.domAnimation);
/** Layout animations and drag (FLIP, shared elements, the question deck): load where a screen needs them. */
export const loadDomMax = () => import('./motion-max').then((m) => m.domMax);

/**
 * LazyMotion with the domAnimation features (loaded after first paint) and MotionConfig wired to the user's
 * choice: reduced turns transform and layout animations off ("always"), full keeps them on even when the OS
 * asks for less ("never"), system follows the OS ("user").
 */
export function MotionProvider({ children, features = 'animation' }: { children: ReactNode; features?: 'animation' | 'max' }) {
  const p = useMotionPref();
  const reducedMotion = p === 'reduced' ? 'always' : p === 'full' ? 'never' : 'user';
  return createElement(
    LazyMotion,
    { features: features === 'max' ? loadDomMax : loadDomAnimation, strict: true },
    createElement(MotionConfig, { reducedMotion, transition: snappy }, children),
  );
}
