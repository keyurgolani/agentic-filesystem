// The structure a files proposal uses (Claude-first wave 3, WP-C7; DECISION-TREE.md §6): the recipe in words (which
// facets become folder levels), what the composer made of it (depth, folders, Bergman's expected find time), the owner's
// folders it keeps and extends, and the alternatives (Claude's, or the built-in ones) as cards with sample paths and
// Use this. The composer compiles every path from the facets; choosing a structure never re-reads a file.
import { useState } from 'react';
import { Icon } from '../../icons';
import { Button, ByClaude, Card, Pill, Skeleton } from '../../ui';
import type { Organization } from '../../shell/v2store';
import { act, invalidate, putJ, useResource } from './api';

interface Level {
  facet: string;
  name?: string;
  group?: string;
  only_if_over?: number;
  domains?: string[];
  min_group?: number;
  granularity?: string;
}
interface Recipe {
  recipe: string;
  why?: string;
  tradeoff?: string;
  families: Record<string, { levels: Level[] }>;
  existing?: { mode?: string };
}
interface Stats {
  placed: number;
  left: number;
  depth: { mean: number; max: number };
  top_breadth: number;
  folders: number;
  folder_size: { median: number; p90: number };
  expected_find_s: number | null;
}
interface Compiled {
  stats: Stats;
  samples: string[];
  anchors: { rel: string; facet: string; value: string; items: number }[];
  keep_score: number;
  warnings: { text: string }[];
}
interface StructureRes {
  recipe: Recipe;
  chosen: boolean;
  alternatives: Recipe[];
  builtin: { recipe: string }[];
  compiled: Compiled | null;
}

const WORD: Record<string, string> = {
  domain: 'area', entity: 'who it’s from', person: 'person', period: 'year', doc_type: 'kind of document', event: 'event', content: 'what it shows',
  unit: 'project', platform: 'platform', provenance: 'where it came from', project: 'project', place: 'place', fixed: '', family: 'kind of file',
};
const TITLE: Record<string, string> = { 'household-v1': 'By area, then who it’s from', 'person-first-v1': 'Family members first', 'time-first-v1': 'By year first', 'owner-first-v1': 'Each person’s own records, shared things by area' };

const FAMILY: Record<string, string> = { document: 'Documents', documents: 'Documents', photos: 'Photos', image: 'Photos', code: 'Code', software: 'Software', archive: 'Archives', media: 'Media' };

/** Every family of a recipe in plain words (WP-C14b: alternatives for every family): ["Documents: area → …", "Photos: …"]. */
export function familyWords(r: Recipe): string[] {
  return Object.keys(r.families ?? {})
    .map((f) => {
      const w = recipeWords({ ...r, families: { document: r.families![f] } } as Recipe);
      return w ? `${FAMILY[f] ?? f}: ${w}` : '';
    })
    .filter(Boolean);
}

/** A recipe's document levels in plain words: "area → who it’s from (3 or more) → year (past 25)". */
export function recipeWords(r: Recipe): string {
  const lv = r.families?.document?.levels ?? r.families?.[Object.keys(r.families ?? {})[0]]?.levels ?? [];
  return lv
    .filter((l) => l.facet !== 'fixed')
    .map((l) => {
      const w = l.facet === 'person' && l.group ? `${l.group} → person` : l.facet === 'person' && l.domains ? 'person (their own records)' : WORD[l.facet] ?? l.facet;
      const extra = l.only_if_over ? ` (past ${l.only_if_over})` : l.min_group && l.min_group > 1 ? ` (${l.min_group} or more)` : '';
      return w + extra;
    })
    .join(' → ');
}

export function StructureChoice({ org }: { org: Organization }) {
  const { data, error } = useResource<StructureRes>(`/api/v1/organizations/${org.id}/structure`, [org.updated_at]);
  const [busy, setBusy] = useState<string | null>(null);
  if (error) return <p className="ws-railp ui-muted">The structure couldn’t be read: {error}</p>;
  if (!data) return <Skeleton kind="card" />;
  const cur = data.recipe;
  const st = data.compiled?.stats;
  const alts = [...data.alternatives, ...data.builtin.filter((b) => b.recipe !== cur.recipe && !data.alternatives.some((a) => a.recipe === b.recipe))];
  const use = async (id: string) => {
    setBusy(id);
    await act(() => putJ(`/api/v1/organizations/${org.id}/structure`, { recipe: id }), 'Couldn’t change the structure');
    setBusy(null);
    invalidate();
  };
  return (
    <div className="ws-structure" aria-label="Structure">
      <Card pad className="ws-st-cur">
        <div className="ws-st-h">
          <Icon name="tree" size={14} />
          <b>{TITLE[cur.recipe] ?? cur.recipe}</b>
          {data.chosen ? <Pill tone="ok">In use</Pill> : <Pill tone="neutral">Default</Pill>}
        </div>
        {familyWords(cur).map((w) => (
          <p key={w} className="ws-st-words">
            {w}
          </p>
        ))}
        {cur.why && (
          <ByClaude>
            <span>{cur.why}</span>
          </ByClaude>
        )}
        {st && (
          <p className="ws-st-num ui-muted">
            {st.placed.toLocaleString()} placed · {st.folders} folders · {st.depth.mean} levels deep on average (at most {st.depth.max}) · {st.top_breadth} at the top ·
            about {st.expected_find_s ?? '—'} s to find a file
          </p>
        )}
        {(data.compiled?.anchors ?? []).length > 0 && (
          <p className="ws-st-num">
            <Icon name="check" size={12} /> Your folders kept and extended: {data.compiled!.anchors.slice(0, 6).map((a) => a.rel).join(', ')}
          </p>
        )}
        {(data.compiled?.warnings ?? []).map((w) => (
          <p key={w.text} className="ws-st-warn">
            <Icon name="warning" size={12} /> {w.text}
          </p>
        ))}
        {(data.compiled?.samples ?? []).length > 0 && (
          <ul className="ws-st-samples" aria-label="Example folders">
            {data.compiled!.samples.slice(0, 6).map((s) => (
              <li key={s}>
                <code>{s}/</code>
              </li>
            ))}
          </ul>
        )}
      </Card>
      {alts.length > 0 && <div className="ws-rail-h">Other structures</div>}
      {alts.map((a) => {
        const full = data.alternatives.find((x) => x.recipe === a.recipe);
        return (
          <Card key={a.recipe} pad className="ws-st-alt">
            <div className="ws-st-h">
              <b>{TITLE[a.recipe] ?? a.recipe}</b>
              <span className="sp" />
              <Button size="xs" variant="secondary" busy={busy === a.recipe} onClick={() => void use(a.recipe)}>
                Use this
              </Button>
            </div>
            {full &&
              familyWords(full).map((w) => (
                <p key={w} className="ws-st-words">
                  {w}
                </p>
              ))}
            {full?.why && (
              <ByClaude>
                <span>{full.why}</span>
              </ByClaude>
            )}
            {full?.tradeoff && <p className="ws-st-num ui-muted">Trade-off: {full.tradeoff}</p>}
          </Card>
        );
      })}
    </div>
  );
}
