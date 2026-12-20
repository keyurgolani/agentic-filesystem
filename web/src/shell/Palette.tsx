// The command palette's shell: the palette itself (PaletteInner.tsx) loads the first time ⌘K opens it.
import { lazy, Suspense } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence } from 'motion/react';
import { useV2 } from './v2store';

const PaletteInner = lazy(() => import('./PaletteInner'));

export function Palette() {
  const open = useV2((s) => s.paletteOpen);
  return createPortal(
    <AnimatePresence>
      {open && (
        <Suspense key="pal" fallback={null}>
          <PaletteInner />
        </Suspense>
      )}
    </AnimatePresence>,
    document.body,
  );
}
