import { cloneElement, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type FocusEvent as RFocusEvent, type MouseEvent as RMouseEvent, type ReactElement, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, m } from 'motion/react';
import { gentle, snappy, useReduced } from '../motion';
import { IconButton } from './Button';
import { Kbd } from './display';

/** The phone layout (PRODUCT.md §12): sheets come up from the bottom, the chat is a full-height sheet. */
const NARROW = '(max-width: 760px)';
const narrowMq = typeof window !== 'undefined' ? window.matchMedia(NARROW) : null;
const subNarrow = (f: () => void) => {
  narrowMq?.addEventListener('change', f);
  return () => narrowMq?.removeEventListener('change', f);
};
export const isNarrow = () => !!narrowMq?.matches;
export function useNarrow(): boolean {
  return useSyncExternalStore(subNarrow, isNarrow, () => false);
}

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])';

/** Esc closes, focus moves in on open and back to where it was on close; Tab stays inside when `trap`. */
function useDialogFocus(open: boolean, ref: RefObject<HTMLElement | null>, onClose: () => void, trap: boolean) {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (!open) return;
    const prev = document.activeElement as HTMLElement | null;
    const t = setTimeout(() => {
      const el = ref.current;
      if (!el || el.contains(document.activeElement)) return;
      const auto = el.querySelector<HTMLElement>('[data-autofocus]');
      (auto ?? el.querySelector<HTMLElement>(FOCUSABLE) ?? el).focus();
    }, 0);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        closeRef.current();
        return;
      }
      if (trap && e.key === 'Tab' && ref.current) {
        const els = [...ref.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((x) => x.offsetParent !== null);
        if (!els.length) return;
        const first = els[0];
        const last = els[els.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      clearTimeout(t);
      document.removeEventListener('keydown', onKey, true);
      if (prev && document.contains(prev) && typeof prev.focus === 'function') prev.focus();
    };
  }, [open, ref, trap]);
}

export interface Anchor {
  x: number;
  y: number;
  /** Where the popover grows from (the anchor's side). */
  placement?: 'below' | 'above' | 'right' | 'point';
  width?: number;
}

/** A popover or menu: scale 0.96 → 1 and fade from its anchor (snappy); click outside or Esc closes. */
export function Popover({
  open,
  onClose,
  anchor,
  label,
  children,
  className,
  width,
}: {
  open: boolean;
  onClose: () => void;
  anchor: Anchor | null;
  label: string;
  children: ReactNode;
  className?: string;
  width?: number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; origin: string } | null>(null);
  useDialogFocus(open, ref, onClose, false);
  useLayoutEffect(() => {
    if (!open || !anchor || !ref.current) return;
    const r = ref.current.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = anchor.x;
    let top = anchor.y;
    let origin = 'top left';
    if (anchor.placement === 'above') {
      top = anchor.y - r.height - 8;
      origin = 'bottom left';
    } else if (anchor.placement === 'right') {
      left = anchor.x + 8;
      top = Math.max(8, Math.min(anchor.y - r.height, vh - r.height - 8));
      origin = 'bottom left';
    }
    if (left + r.width > vw - 8) {
      left = Math.max(8, vw - r.width - 8);
      origin = origin.replace('left', 'right');
    }
    if (top + r.height > vh - 8) {
      top = Math.max(8, vh - r.height - 8);
      origin = origin.replace('top', 'bottom');
    }
    setPos({ left, top: Math.max(8, top), origin });
  }, [open, anchor]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const t = setTimeout(() => document.addEventListener('pointerdown', onDown, true), 0);
    return () => {
      clearTimeout(t);
      document.removeEventListener('pointerdown', onDown, true);
    };
  }, [open, onClose]);
  return createPortal(
    <AnimatePresence>
      {open && anchor && (
        <m.div
          ref={ref}
          role="dialog"
          aria-label={label}
          className={'ui-popover ui-root' + (className ? ' ' + className : '')}
          style={{ left: pos?.left ?? anchor.x, top: pos?.top ?? anchor.y, width, transformOrigin: pos?.origin ?? 'top left', visibility: pos ? 'visible' : 'hidden' }}
          initial={{ opacity: 0, scale: 0.96 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={{ opacity: 0, scale: 0.98, transition: { duration: 0.1 } }}
          transition={snappy}
        >
          {children}
        </m.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}

/**
 * A modal sheet with a scrim: centred on a desktop (gentle; exit 30 % faster), a bottom sheet on a phone (slides up;
 * drag the grabber down or press Close to dismiss: the gesture always has its button twin).
 */
export function Sheet({
  open,
  onClose,
  title,
  children,
  footer,
  width,
  className,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  footer?: ReactNode;
  width?: number;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const narrow = useNarrow();
  const reduced = useReduced();
  useDialogFocus(open, ref, onClose, true);
  const cls = 'ui-sheet ui-root' + (narrow ? ' bottom' : '') + (className ? ' ' + className : '');
  return createPortal(
    <AnimatePresence>
      {open && (
        <>
          <m.div key="scrim" className="ui-scrim" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.15 }} onClick={onClose} />
          {narrow ? (
            <m.div
              key="bsheet"
              ref={ref}
              role="dialog"
              aria-modal="true"
              aria-label={title}
              className={cls}
              initial={reduced ? { opacity: 0 } : { opacity: 0, y: 32 }}
              animate={{ opacity: 1, y: 0 }}
              exit={reduced ? { opacity: 0 } : { opacity: 0, y: 24, transition: { ...gentle, stiffness: 240 } }}
              transition={gentle}
            >
              <SheetGrab onClose={onClose} sheet={ref} />
              <div className="ui-sheet-head">
                <h2>{title}</h2>
                <IconButton icon="x" label="Close" size="sm" onClick={onClose} />
              </div>
              <div className="ui-sheet-body">{children}</div>
              {footer && <div className="ui-sheet-foot">{footer}</div>}
            </m.div>
          ) : (
            <m.div
              key="sheet"
              ref={ref}
              role="dialog"
              aria-modal="true"
              aria-label={title}
              className={cls}
              style={{ x: '-50%', y: '-50%', width: width ? `min(${width}px, calc(100vw - 32px))` : undefined }}
              initial={{ opacity: 0, scale: 0.97, y: 'calc(-50% + 24px)' }}
              animate={{ opacity: 1, scale: 1, y: '-50%' }}
              exit={{ opacity: 0, scale: 0.98, y: 'calc(-50% + 16px)', transition: { ...gentle, stiffness: 240 } }}
              transition={gentle}
            >
              <div className="ui-sheet-head">
                <h2>{title}</h2>
                <IconButton icon="x" label="Close" size="sm" onClick={onClose} />
              </div>
              <div className="ui-sheet-body">{children}</div>
              {footer && <div className="ui-sheet-foot">{footer}</div>}
            </m.div>
          )}
        </>
      )}
    </AnimatePresence>,
    document.body,
  );
}

/** The bottom sheet's grabber: dragging it down past 90 px (or flicking) closes the sheet; it follows the finger 1:1. */
function SheetGrab({ onClose, sheet }: { onClose: () => void; sheet: RefObject<HTMLDivElement | null> }) {
  const start = useRef<{ y: number; t: number } | null>(null);
  const move = (dy: number) => {
    const el = sheet.current;
    if (el) el.style.transform = dy > 0 ? `translateY(${dy}px)` : '';
  };
  return (
    <div
      className="ui-sheet-grab"
      aria-hidden="true"
      onPointerDown={(e) => {
        start.current = { y: e.clientY, t: performance.now() };
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => start.current && move(e.clientY - start.current.y)}
      onPointerUp={(e) => {
        const s = start.current;
        start.current = null;
        if (!s) return;
        const dy = e.clientY - s.y;
        const v = dy / Math.max(1, performance.now() - s.t);
        if (dy > 90 || v > 0.7) onClose();
        else move(0);
      }}
      onPointerCancel={() => {
        start.current = null;
        move(0);
      }}
    >
      <i />
    </div>
  );
}

/**
 * A drawer from the right edge (the chat). Slides 28 px and fades (gentle). It never opens by itself: the
 * caller opens it only on the user's request. `modal` adds a scrim (narrow windows, where it overlays).
 */
export function Drawer({
  open,
  onClose,
  label,
  children,
  modal,
  className,
}: {
  open: boolean;
  onClose: () => void;
  label: string;
  children: ReactNode;
  modal?: boolean;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const narrow = useNarrow();
  const reduced = useReduced();
  useDialogFocus(open, ref, onClose, !!modal);
  // On a phone the chat is a full-height sheet from the bottom (PRODUCT.md §12).
  const from = narrow ? { y: reduced ? 0 : 40, x: 0 } : { x: reduced ? 0 : 28, y: 0 };
  const to = narrow ? { y: reduced ? 0 : 28, x: 0 } : { x: reduced ? 0 : 20, y: 0 };
  return createPortal(
    <AnimatePresence>
      {open && (
        <>
          {modal && <m.div key="scrim" className="ui-scrim" style={{ zIndex: 49 }} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.15 }} onClick={onClose} />}
          <m.section
            key="drawer"
            ref={ref}
            role={modal ? 'dialog' : 'complementary'}
            aria-modal={modal || undefined}
            aria-label={label}
            className={'ui-drawer ui-root' + (narrow ? ' bottom' : '') + (className ? ' ' + className : '')}
            initial={{ opacity: 0, ...from }}
            animate={{ opacity: 1, x: 0, y: 0 }}
            exit={{ opacity: 0, ...to, transition: { ...gentle, stiffness: 240 } }}
            transition={gentle}
          >
            {children}
          </m.section>
        </>
      )}
    </AnimatePresence>,
    document.body,
  );
}

/** A tooltip on hover (after 500 ms) or keyboard focus (at once), with an optional shortcut. */
export function Tooltip({ text, kbd, children }: { text: string; kbd?: string; children: ReactElement<{ onMouseEnter?: unknown; onMouseLeave?: unknown; onFocus?: unknown; onBlur?: unknown; ref?: unknown }> }) {
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const show = (el: Element, now: boolean) => {
    clearTimeout(timer.current);
    const r = el.getBoundingClientRect();
    const go = () => setAt({ x: r.left + r.width / 2, y: r.bottom + 6 });
    if (now) go();
    else timer.current = setTimeout(go, 500);
  };
  const hide = () => {
    clearTimeout(timer.current);
    setAt(null);
  };
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <>
      {cloneElement(children, {
        onMouseEnter: (e: RMouseEvent) => show(e.currentTarget, false),
        onMouseLeave: hide,
        onFocus: (e: RFocusEvent) => e.currentTarget.matches(':focus-visible') && show(e.currentTarget, true),
        onBlur: hide,
      })}
      {at &&
        createPortal(
          <div className="ui-tooltip" role="tooltip" style={{ left: at.x, top: at.y, transform: 'translateX(-50%)' }}>
            {text}
            {kbd && <Kbd>{kbd}</Kbd>}
          </div>,
          document.body,
        )}
    </>
  );
}
