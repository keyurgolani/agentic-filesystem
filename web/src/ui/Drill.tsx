// A tree as a drill-down list (the phone, PRODUCT.md §12: "trees become drill-down lists"). The same TreeNode data as
// Tree: a row per child of the open folder (icon, name, change tag, note line, count), a tap opens a folder, the back
// row goes up, and each row's ⋯ button (or a long press) opens its menu: every gesture has a button. Rows are 52 px.
import { useEffect, useMemo, useRef, useState, type MouseEvent as RMouseEvent, type ReactNode } from 'react';
import { Icon } from '../icons';
import { longPress } from '../menu';
import { ChangeBadge, type TreeNode } from './Tree';
import { FileIcon } from './display';

const TONE_WORD: Record<string, string> = {
  added: 'added in this revision',
  changed: 'changed in this revision',
  removed: 'removed in this revision',
  struck: 'goes to the Recycle Bin',
};

export function DrillTree({
  nodes,
  rootLabel,
  label,
  onOpen,
  onMenu,
  onSelect,
}: {
  nodes: TreeNode[];
  rootLabel: ReactNode;
  label: string;
  /** A folder was opened (lazy children load here). */
  onOpen?: (id: string) => void;
  /** The row's menu (⋯ or a long press); return false when the row has none. */
  onMenu?: (id: string, at: { x: number; y: number }) => boolean | void;
  onSelect?: (id: string) => void;
}) {
  const [path, setPath] = useState<string[]>([]);
  const byId = useMemo(() => {
    const m = new Map<string, TreeNode>();
    const walk = (list: TreeNode[]) => list.forEach((n) => (m.set(n.id, n), n.children && walk(n.children)));
    walk(nodes);
    return m;
  }, [nodes]);
  // A folder that disappeared (a new revision) closes back to the nearest one that still exists.
  const live = path.filter((id) => byId.has(id));
  const cur = live.length ? byId.get(live[live.length - 1])! : null;
  const list = cur ? cur.children ?? [] : nodes;
  const listRef = useRef<HTMLUListElement>(null);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>('button')?.focus({ preventScroll: true });
  }, [live.length]);
  const open = (n: TreeNode) => {
    setPath([...live, n.id]);
    onOpen?.(n.id);
  };
  const up = () => setPath(live.slice(0, -1));
  return (
    <nav className="ui-drill" aria-label={label}>
      <div className="ui-drill-crumb">
        {cur ? (
          <button type="button" className="ui-drill-back" onClick={up} aria-label={`Back to ${live.length > 1 ? byId.get(live[live.length - 2])?.text ?? 'the folder above' : typeof rootLabel === 'string' ? rootLabel : 'the top'}`}>
            <Icon name="chevronLeft" size={18} />
            <span className="ui-ell">{live.length > 1 ? byId.get(live[live.length - 2])?.label : rootLabel}</span>
          </button>
        ) : null}
        <b className="ui-ell" aria-live="polite">
          {cur ? cur.label : rootLabel}
        </b>
      </div>
      <ul className="ui-drill-list" ref={listRef}>
        {list.map((n) => (
          <DrillRow key={n.id} n={n} onOpen={() => open(n)} onMenu={onMenu} onSelect={onSelect} />
        ))}
        {!list.length && <li className="ui-drill-empty">Nothing here.</li>}
      </ul>
    </nav>
  );
}

function DrillRow({ n, onOpen, onMenu, onSelect }: { n: TreeNode; onOpen: () => void; onMenu?: (id: string, at: { x: number; y: number }) => boolean | void; onSelect?: (id: string) => void }) {
  const kids = !!n.children?.length;
  const lp = onMenu ? longPress((x, y) => onMenu(n.id, { x, y })) : {};
  const menuAt = (e: RMouseEvent<HTMLElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    onMenu?.(n.id, { x: r.right - 8, y: r.bottom });
  };
  return (
    <li className={'ui-drill-row' + (n.tone ? ' ' + n.tone : '')}>
      <button
        type="button"
        className="ui-drill-main"
        onClick={() => (kids ? onOpen() : onSelect?.(n.id))}
        aria-description={n.tone ? TONE_WORD[n.tone] : undefined}
        {...lp}
        onContextMenu={(e) => {
          if (!onMenu) return;
          e.preventDefault();
          onMenu(n.id, { x: e.clientX, y: e.clientY });
        }}
      >
        {n.kind ? <FileIcon kind={n.kind} icon={n.icon} size={26} /> : <span className="ui-drill-ic"><Icon name={n.icon ?? 'folder'} size={18} /></span>}
        <span className="ui-drill-t">
          <span className="nm">
            <span className="ui-ell">{n.label}</span>
            {n.change && <ChangeBadge change={n.change} />}
          </span>
          {n.note && <span className="note ui-ell">{n.note}</span>}
          {n.tone && TONE_WORD[n.tone] && <span className="ui-sr">, {TONE_WORD[n.tone]}</span>}
        </span>
        {n.meta && <span className="meta">{n.meta}</span>}
        {kids && <Icon name="chevron" size={16} />}
      </button>
      {onMenu && (
        <button type="button" className="ui-drill-more" aria-label={`More for ${n.text ?? 'this item'}`} aria-haspopup="menu" onClick={menuAt}>
          <Icon name="more" size={18} />
        </button>
      )}
    </li>
  );
}
