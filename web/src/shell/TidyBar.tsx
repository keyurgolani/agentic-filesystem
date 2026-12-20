// The floating bar in Browse: while a folder is being organized, its bar follows you into the folder and the
// folders inside it, with the status and one way back (answer the questions, review the plan, see what changed).
import { ClaudeMark } from '../icons';
import { Button } from '../ui';
import { useStore } from '../store';
import { plural } from '../util';
import { go, useV2, type Organization } from './v2store';

const FINAL = ['undone', 'archived', 'failed', 'done', 'done_with_skips'];

/** Claude (or the applier) is busy in this organization: the tray and the bar show the working light. */
export const isWorking = (org: Organization) => ['created', 'understanding', 'proposing', 'refining', 'approved', 'applying', 'undoing'].includes(org.state) || !!org.status.running;

export function FolderTidyBar() {
  const cwd = useStore((s) => s.cwd);
  const narrow = useV2((s) => s.narrow);
  const org = useV2((s) => s.orgs.find((o) => !FINAL.includes(o.state) && o.scope.folders.some((f) => cwd === f || cwd.startsWith(f + '/'))) ?? null);
  if (!org || narrow) return null;
  const here = org.scope.folders.includes(cwd);
  const { label, stage } = next(org);
  return (
    <div className={'tidy-bar browse' + (org.status.needs_you ? ' needs' : '') + (isWorking(org) ? ' working' : '')} role="region" aria-label="Floating bar">
      <span className="tidy-spark" aria-hidden="true">
        <ClaudeMark size={14} />
      </span>
      <div className="tidy-bar-row">
        <span className={'tidy-state t-' + org.status.tone}>
          <i aria-hidden="true" />
          <span className="ui-ell">
            <b>{here ? `Organizing ${org.title}` : `Organizing ${org.title}, around this folder`}</b> · {org.status.text}
          </span>
        </span>
        <span className="sp" />
        <Button size="sm" variant={org.status.needs_you ? 'claude' : 'secondary'} iconRight="arrowRight" onClick={() => go({ view: 'org', id: org.id, stage })}>
          {label}
        </Button>
      </div>
    </div>
  );
}

function next(o: Organization): { label: string; stage: Organization['stage'] } {
  if (o.state === 'clarifying') return { label: `Answer ${plural(o.questions_open, 'question')}`, stage: 'clarify' };
  if (o.state === 'ready' || o.state === 'stale' || o.state === 'refining') return { label: o.stage === 'refine' ? 'Back to the split' : 'Review it side by side', stage: o.stage };
  if (o.state === 'approved' || o.state === 'applying') return { label: 'Watch it apply', stage: 'apply' };
  if (o.state === 'done' || o.state === 'done_with_skips') return { label: 'See what changed', stage: 'done' };
  return { label: 'Open', stage: o.stage };
}
