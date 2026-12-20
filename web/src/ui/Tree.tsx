import { useMemo, useState, type HTMLAttributes, type KeyboardEvent, type ReactNode } from 'react';
import { ClaudeMark, Icon, KindGlyph } from '../icons';
import { FileIcon } from './display';

export type ChangeTag = 'new' | 'moved' | 'renamed' | 'kept' | 'asis' | 'photos' | 'unwrapped';
// Lagoon 2: an icon and a lowercase word, never ALL CAPS (DESIGN-LANGUAGE §2.4).
const CHANGE_WORD: Record<ChangeTag, [string, string]> = {
  new: ['plus', 'new'], moved: ['arrowRight', 'moved'], renamed: ['pencil', 'renamed'], kept: ['check', 'kept whole'], asis: ['check', 'kept as is'],
  photos: ['image', 'organized as photos'], unwrapped: ['archive', 'unwrapped'],
};

export interface TreeNode {
  id: string;
  label: ReactNode;
  /** Plain text for type-ahead and screen readers when label is not a string. */
  text?: string;
  kind?: string;
  icon?: string;
  meta?: ReactNode;
  change?: ChangeTag;
  /** A short note after the name ("was “Report final (2).docx”, the newest"). */
  note?: ReactNode;
  /** hl: highlighted (what a change touches); struck: leaves (to the Recycle Bin); added, changed, removed: a revision's diff. */
  tone?: 'hl' | 'struck' | 'added' | 'changed' | 'removed';
  children?: TreeNode[];
}

/** A node's icon: folders and files as kind glyphs (a code project's folder carries </>), anything else as its icon. */
function treeIcon(n: TreeNode) {
  if (n.icon === 'folder') return <KindGlyph kind="folder" size={18} />;
  if (n.icon === 'box') return <KindGlyph kind="folder" project size={18} />;
  if (n.icon === 'doc' || n.icon === 'file') {
    const t = n.text ?? (typeof n.label === 'string' ? n.label : '');
    const ext = /\.([a-z0-9]{1,5})$/i.exec(t)?.[1];
    return <KindGlyph kind="doc" ext={ext} size={18} />;
  }
  return <Icon name={n.icon!} />;
}

export function ChangeBadge({ change }: { change: ChangeTag }) {
  const [icon, word] = CHANGE_WORD[change];
  return (
    <span className={'ui-change ' + change}>
      <Icon name={icon} size={11} />
      {word}
    </span>
  );
}

interface Flat {
  node: TreeNode;
  depth: number;
  parent: string | null;
  hasKids: boolean;
}

/**
 * A tree (role=tree): arrow keys move, Right opens or goes to the first child, Left closes or goes to the
 * parent, Home/End jump, Enter activates. One tab stop (roving focus on the tree element).
 */
export function Tree({
  nodes,
  label,
  selected,
  onSelect,
  onActivate,
  expanded: expandedProp,
  onExpandedChange,
  defaultExpanded = [],
  rowProps,
}: {
  nodes: TreeNode[];
  label: string;
  selected?: string | null;
  onSelect?: (id: string) => void;
  onActivate?: (id: string) => void;
  expanded?: ReadonlySet<string>;
  onExpandedChange?: (next: Set<string>) => void;
  defaultExpanded?: string[];
  /** Extra attributes for a row (drag and drop, a context menu, a title). */
  rowProps?: (node: TreeNode) => HTMLAttributes<HTMLDivElement> | undefined;
}) {
  const [own, setOwn] = useState<Set<string>>(() => new Set(defaultExpanded));
  const expanded = expandedProp ?? own;
  const setExpanded = (next: Set<string>) => (onExpandedChange ? onExpandedChange(next) : setOwn(next));
  const [focus, setFocus] = useState<string | null>(selected ?? nodes[0]?.id ?? null);

  const flat = useMemo(() => {
    const out: Flat[] = [];
    const walk = (list: TreeNode[], depth: number, parent: string | null) => {
      for (const n of list) {
        const hasKids = !!n.children?.length;
        out.push({ node: n, depth, parent, hasKids });
        if (hasKids && expanded.has(n.id)) walk(n.children!, depth + 1, n.id);
      }
    };
    walk(nodes, 0, null);
    return out;
  }, [nodes, expanded]);

  const idx = Math.max(0, flat.findIndex((f) => f.node.id === focus));
  const move = (i: number) => {
    const f = flat[Math.max(0, Math.min(flat.length - 1, i))];
    if (f) {
      setFocus(f.node.id);
      onSelect?.(f.node.id);
    }
  };
  const toggle = (id: string, open?: boolean) => {
    const next = new Set(expanded);
    if (open ?? !next.has(id)) next.add(id);
    else next.delete(id);
    setExpanded(next);
  };
  const onKey = (e: KeyboardEvent) => {
    const cur = flat[idx];
    if (!cur) return;
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        move(idx + 1);
        break;
      case 'ArrowUp':
        e.preventDefault();
        move(idx - 1);
        break;
      case 'Home':
        e.preventDefault();
        move(0);
        break;
      case 'End':
        e.preventDefault();
        move(flat.length - 1);
        break;
      case 'ArrowRight':
        e.preventDefault();
        if (cur.hasKids && !expanded.has(cur.node.id)) toggle(cur.node.id, true);
        else if (cur.hasKids) move(idx + 1);
        break;
      case 'ArrowLeft':
        e.preventDefault();
        if (cur.hasKids && expanded.has(cur.node.id)) toggle(cur.node.id, false);
        else if (cur.parent) move(flat.findIndex((f) => f.node.id === cur.parent));
        break;
      case 'Enter':
      case ' ':
        e.preventDefault();
        if (onActivate) onActivate(cur.node.id);
        else if (cur.hasKids) toggle(cur.node.id);
        break;
      case 'ContextMenu':
      case 'F10': {
        // The row's menu from the keyboard (the Menu key or Shift+F10): the same menu as a right-click.
        if (e.key === 'F10' && !e.shiftKey) break;
        e.preventDefault();
        const row = document.getElementById(`tn-${cssId(cur.node.id)}`);
        if (!row) break;
        const r = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + Math.min(r.width / 2, 160), clientY: r.bottom }));
        break;
      }
    }
  };

  return (
    <div className="ui-tree" role="tree" aria-label={label} tabIndex={0} onKeyDown={onKey} aria-activedescendant={focus && flat.some((f) => f.node.id === focus) ? `tn-${cssId(focus)}` : undefined}>
      {flat.map((f) => {
        const n = f.node;
        const open = expanded.has(n.id);
        return (
          <div
            key={n.id}
            {...(rowProps?.(n) ?? {})}
            id={`tn-${cssId(n.id)}`}
            role="treeitem"
            aria-level={f.depth + 1}
            aria-expanded={f.hasKids ? open : undefined}
            aria-selected={selected === n.id}
            aria-description={n.tone ? TONE_WORD[n.tone] : undefined}
            className={'ui-tn' + (focus === n.id ? ' focus' : '') + (n.tone ? ' ' + n.tone : '')}
            style={{ paddingLeft: 10 + f.depth * 20 }}
            onClick={() => {
              setFocus(n.id);
              onSelect?.(n.id);
              if (f.hasKids && !onSelect) toggle(n.id);
            }}
            onDoubleClick={() => onActivate?.(n.id)}
          >
            <span
              className={'tw' + (open ? ' open' : '')}
              onClick={(e) => {
                if (!f.hasKids) return;
                e.stopPropagation();
                toggle(n.id);
              }}
              aria-hidden="true"
            >
              {f.hasKids && <Icon name="chevron" size={14} />}
            </span>
            {n.kind ? <FileIcon kind={n.kind} icon={n.icon} size={22} /> : n.icon && treeIcon(n)}
            <span className="nm ui-ell">{n.label}</span>
            {n.change && <ChangeBadge change={n.change} />}
            {n.note && <span className="note ui-ell">{n.note}</span>}
            {n.meta && <span className="meta">{n.meta}</span>}
            {n.tone && TONE_WORD[n.tone] && <span className="ui-sr">, {TONE_WORD[n.tone]}</span>}
          </div>
        );
      })}
    </div>
  );
}

/** Diff and recycle tones in words, for screen readers (the bar and the colour are never alone: PRODUCT.md §13). */
const TONE_WORD: Record<string, string> = {
  added: 'added in this revision',
  changed: 'changed in this revision',
  removed: 'removed in this revision',
  struck: 'goes to the Recycle Bin',
};

export const cssId = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, (c) => '_' + c.charCodeAt(0).toString(16));

/** A file row with an optional note line (a Note, or Claude's understanding in clay with the spark). */
export function FileRow({
  name,
  kind,
  size,
  kindLabel,
  date,
  note,
  noteByClaude,
  selected,
  onClick,
}: {
  name: string;
  kind: string;
  size?: string;
  kindLabel?: string;
  date?: string;
  note?: ReactNode;
  noteByClaude?: boolean;
  selected?: boolean;
  onClick?: () => void;
}) {
  return (
    <div className={'ui-frow' + (selected ? ' sel' : '')} onClick={onClick} role="row" aria-selected={selected}>
      <div className="nm">
        <FileIcon kind={kind} />
        <div style={{ minWidth: 0 }}>
          <div className="ui-ell">{name}</div>
          {note && (
            <div className={'note' + (noteByClaude ? ' clay' : '')}>
              {noteByClaude && <ClaudeMark size={11} />}
              <span className="ui-ell">{note}</span>
            </div>
          )}
        </div>
      </div>
      <div className="sz">{size}</div>
      <div className="kd">{kindLabel}</div>
      <div className="dt">{date}</div>
    </div>
  );
}

/** A photo tile: keeper (check), recycle (dimmed), top pick, and hover/focus actions. */
export function PhotoTile({
  src,
  alt,
  w = 120,
  h = 90,
  keeper,
  recycle,
  topPick,
  actions,
}: {
  src?: string;
  alt: string;
  w?: number;
  h?: number;
  keeper?: boolean;
  recycle?: boolean;
  topPick?: boolean;
  actions?: ReactNode;
}) {
  return (
    <figure className={'ui-ph' + (recycle ? ' recycle' : '')} style={{ width: w, height: h, margin: 0 }} tabIndex={actions ? 0 : undefined}>
      {src ? <img src={src} alt={alt} loading="lazy" decoding="async" /> : <span role="img" aria-label={alt} style={{ display: 'block', width: '100%', height: '100%' }} />}
      {topPick && (
        <span className="ui-ph-badge ui-pill ok">
          <Icon name="star" />
          Top pick
        </span>
      )}
      {keeper != null && (
        <span className={'chk' + (keeper ? ' on' : '')} aria-label={keeper ? 'Kept' : 'Not kept'}>
          {keeper && <Icon name="check" size={12} strokeWidth={2.4} />}
        </span>
      )}
      {recycle && <span className="ui-sr">Goes to the Recycle Bin</span>}
      {actions && <div className="acts">{actions}</div>}
    </figure>
  );
}
