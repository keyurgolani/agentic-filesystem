// Generic stage frames for every lens (WP-O2): the fallbacks the shell uses when no lens-specific frame is registered,
// and the revision note. Apply and Done are in Apply.tsx (WP-A1). Since wave 4 the old files organizer is not a frame:
// Propose and Refine fall back to the files lens (FilesPropose.tsx), which an organization with both lenses shows too.
import type { ReactNode } from 'react';
import { ByClaude, ClaudeSay } from '../../ui';
import type { StageFrameProps } from '../../shell/registry';
import type { Organization, StageKey } from '../../shell/v2store';
import { UnderstandFrame } from './Understand';
import { ClarifyFrame } from './Clarify';
import { ApplyFrame, DoneFrame } from './Apply';
import { FilesProposeFrame } from './FilesPropose';

export { ApplyFrame, DoneFrame };

export function RevisionNote({ org }: { org: Organization }) {
  const r = org.revisions.at(-1);
  if (!r || r.by !== 'claude') return null;
  return (
    <ClaudeSay className="ws-revnote">
      <ByClaude>Revision {r.n}</ByClaude>
      <p style={{ margin: '6px 0 0' }}>{r.summary ?? 'A new revision is ready.'}</p>
    </ClaudeSay>
  );
}

export const FALLBACK: Record<StageKey, (p: StageFrameProps) => ReactNode> = {
  understand: UnderstandFrame,
  clarify: ClarifyFrame,
  propose: FilesProposeFrame,
  refine: FilesProposeFrame,
  apply: ApplyFrame,
  done: DoneFrame,
};

