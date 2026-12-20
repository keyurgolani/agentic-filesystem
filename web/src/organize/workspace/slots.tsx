// The workspace's slots: a stage frame puts its own controls on the right of the stepper (HeadSlot) and its own
// facts and actions in the bottom bar (useBar). Kept apart from Workspace.tsx so frames don't import the shell.
import { createContext, useContext, useEffect, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

export interface Bar {
  facts?: ReactNode;
  actions?: ReactNode;
  /** What ⌘↵ does on this stage. */
  main?: () => void;
}
export interface Slots {
  head: HTMLElement | null;
  bar: Bar | null;
  setBar: (b: Bar | null) => void;
  /** An organization with both lenses shows one part at a time (Files or Photos); frames can switch it. */
  lens?: 'files' | 'photos';
  setLens?: (l: 'files' | 'photos') => void;
}
export const SlotCtx = createContext<Slots>({ head: null, bar: null, setBar: () => {} });

/** Controls a stage puts on the right of the stepper (mockups: Before/After, the Propose tabs, Stop after this file). */
export function HeadSlot({ children }: { children: ReactNode }) {
  const { head } = useContext(SlotCtx);
  return head ? createPortal(children, head) : null;
}
/** A stage's own bottom bar: facts on the left, actions on the right, `main` for ⌘↵. Cleared when the stage leaves. */
export function useBar(bar: Bar | null, deps: unknown[]) {
  const { setBar } = useContext(SlotCtx);
  useEffect(() => {
    setBar(bar);
    return () => setBar(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}
