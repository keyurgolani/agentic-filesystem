// Extension points of the new shell (docs/shell-v2.md): later waves add screens here instead of editing the
// shell. Everything registered is looked up at render time, so a lazily loaded module can register itself.
//
//   registerView('name', Component)               a main-surface view at #!name (Settings, Home are built in)
//   registerStageFrame(stage, Component, lens?)   the body of one organize stage (WP-O2 and later); a lens-specific
//                                                 frame wins over a generic one
//   registerInspectorPanel(id, Component, order)  a block in the inspector for the selection
//   registerCommand(cmd)                          a command in the palette (⌘K)
import type { ComponentType } from 'react';
import type { Organization, StageKey } from './v2store';

export interface StageFrameProps {
  org: Organization;
  stage: StageKey;
  /** True when the person reopened a finished stage (it must not lose anything). */
  reopened: boolean;
}
export interface InspectorPanelProps {
  paths: string[];
}
export interface Command {
  id: string;
  title: string;
  /** Words it should also match ("tidy", "duplicates"). */
  keywords?: string;
  group: 'Go to' | 'Do' | 'Organize' | 'Settings';
  icon?: string;
  kbd?: string;
  /** Hidden when this returns false (for example: no folder open). */
  when?: () => boolean;
  run: () => void;
}

const views = new Map<string, ComponentType<{ route: Record<string, unknown> }>>();
const frames = new Map<string, ComponentType<StageFrameProps>>();
const panels: { id: string; order: number; C: ComponentType<InspectorPanelProps> }[] = [];
const commands = new Map<string, Command>();
const subs = new Set<() => void>();
const changed = () => subs.forEach((f) => f());
export const onRegistryChange = (f: () => void) => (subs.add(f), () => void subs.delete(f));

export function registerView(name: string, C: ComponentType<{ route: Record<string, unknown> }>) {
  views.set(name, C);
  changed();
}
export const viewFor = (name: string) => views.get(name) ?? null;

export function registerStageFrame(stage: StageKey, C: ComponentType<StageFrameProps>, lens?: 'files' | 'photos') {
  frames.set(lens ? `${lens}:${stage}` : stage, C);
  changed();
}
/** The frame for a stage of an organization: a single-lens organization's own frame first, then the generic one. */
export function frameFor(stage: StageKey, lenses: ('files' | 'photos')[]) {
  if (lenses.length === 1) {
    const own = frames.get(`${lenses[0]}:${stage}`);
    if (own) return own;
  }
  return frames.get(stage) ?? null;
}

export function registerInspectorPanel(id: string, C: ComponentType<InspectorPanelProps>, order = 50) {
  const i = panels.findIndex((p) => p.id === id);
  if (i >= 0) panels.splice(i, 1);
  panels.push({ id, order, C });
  panels.sort((a, b) => a.order - b.order);
  changed();
}
export const inspectorPanels = () => panels;

export function registerCommand(c: Command) {
  commands.set(c.id, c);
  changed();
}
export const allCommands = () => [...commands.values()].filter((c) => !c.when || c.when());
