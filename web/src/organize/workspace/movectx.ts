// Move to… for photos (the twin of dragging photos onto a folder): PhotoMover provides it, every photo grid uses it.
import { createContext } from 'react';

export interface Mover {
  menu: (ids: number[], at: { x: number; y: number }) => void;
}
export const MoveCtx = createContext<Mover | null>(null);
