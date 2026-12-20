// The one-time note after the switch to the new design (WP-Z, decision 10): what changed in a sentence, a way back to
// the previous design for one release, and a dismiss that this browser remembers. A brand-new install (nothing organized
// yet, nothing applied) never sees it: there is no "previous" design for it.
import { useState } from 'react';
import { Button, IconButton } from '../ui';
import { ClaudeMark } from '../icons';
import { setShell } from '../shellpref';
import { lsGet, lsSet } from '../util';
import { go, useV2 } from './v2store';

const KEY = 'afs.welcome.v2';

export function WelcomeNote() {
  const [gone, setGone] = useState(() => !!lsGet<unknown>(KEY, null));
  const known = useV2((s) => s.orgsLoaded && (s.orgs.length > 0 || (s.activity?.history.length ?? 0) > 0));
  const [err, setErr] = useState('');
  if (gone || !known) return null;
  const dismiss = () => {
    lsSet(KEY, 1);
    setGone(true);
  };
  return (
    <section className="v2-welcome" aria-label="Welcome to the new design">
      <span className="ui-cav sm" aria-hidden="true">
        <ClaudeMark size={12} />
      </span>
      <p>
        <b>Welcome to the new design.</b> Organize… now walks you through six steps (Understand, Clarify, Propose, Refine, Apply, Done), and
        everything you started before is under Organizing.{' '}
        <button type="button" className="v2-link" onClick={() => (dismiss(), go({ view: 'settings', section: 'about' }))}>
          What’s new
        </button>
      </p>
      <Button size="sm" variant="ghost" onClick={() => void setShell('v1').then((e) => (e ? setErr(e) : location.reload()))}>
        Switch back to the previous design
      </Button>
      {err && <span className="ui-muted">{err}</span>}
      <IconButton icon="x" label="Dismiss: don’t show this again" size="sm" onClick={dismiss} />
    </section>
  );
}
