// The Claude panel's drawer (PRODUCT.md §8; Lagoon 2, COMPONENTS §13): closed by default, opened only by Ask Claude, ⌘J,
// "Ask about this" or a conversation link (Details in a toast or in Activity). Nothing opens it by itself. A 440 px
// right surface beside the main view from 1100 px (in the inspector's place below 1600 px), an overlay with a scrim
// below 1100 px, and a full-height sheet on a phone.
import { lazy, Suspense } from 'react';
import { Drawer } from '../ui';
import { setClaudeOpen, useStore } from '../store';
import { useV2 } from './v2store';

// The panel loads the first time it opens (it isn't needed for the first paint).
const ClaudePanelV2 = lazy(() => import('../claude/ClaudePanel').then((m) => ({ default: m.ClaudePanelV2 })));

export function ChatDrawer({ push }: { push: boolean }) {
  const open = useStore((s) => s.claudeOpen);
  const narrow = useV2((s) => s.narrow);
  return (
    <Drawer open={open} onClose={() => setClaudeOpen(false)} label="Ask Claude" modal={narrow || !push} className="v2-chat-drawer">
      <Suspense fallback={<div className="ui-skel" style={{ margin: 16, height: 120 }} aria-hidden="true" />}>
        <ClaudePanelV2 onClose={() => setClaudeOpen(false)} />
      </Suspense>
    </Drawer>
  );
}
