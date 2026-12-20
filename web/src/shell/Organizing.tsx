// Organizing (#!organizing): every open organization with its truthful status and the one next step, the Organize tab
// on a phone (PRODUCT.md §12) and a palette destination on a desktop. Finished ones older than 30 days are in Activity.
import { Icon } from '../icons';
import { Button, Card } from '../ui';
import { useStore } from '../store';
import { TopBar } from './TopBar';
import { ContinueCard } from './Home';
import { browse, setV2, useV2 } from './v2store';

export function Organizing() {
  const orgs = useV2((s) => s.orgs);
  const loaded = useV2((s) => s.orgsLoaded);
  const cwd = useStore((s) => s.cwd);
  const roots = useStore((s) => s.roots);
  const needs = orgs.filter((o) => o.status.needs_you);
  const rest = orgs.filter((o) => !o.status.needs_you);
  return (
    <>
      <TopBar title="Organize" />
      <div className="v2-scroll" id="v2-main-content" tabIndex={-1}>
        <div className="v2-orglist">
          <p className="ui-muted v2-orglist-lead">
            Each folder you organize is saved here with its stage. Nothing on your disks changes until you approve a proposal, and every change can be undone.
          </p>
          {!loaded && <div className="ui-skel" style={{ height: 150, borderRadius: 14 }} aria-hidden="true" />}
          {loaded && !orgs.length && (
            <Card pad className="v2-empty">
              <Icon name="wand" size={22} />
              <p>
                <b>Nothing yet.</b> Open a folder in Browse and press <Icon name="wand" size={13} /> (or long-press a folder → Organize…).
              </p>
            </Card>
          )}
          {needs.length > 0 && (
            <section aria-labelledby="org-needs-h">
              <h2 className="v2-h3" id="org-needs-h">
                Needs you <span className="ui-muted ui-num">{needs.length}</span>
              </h2>
              <div className="v2-orglist-cards">
                {needs.map((o) => (
                  <ContinueCard key={o.id} o={o} />
                ))}
              </div>
            </section>
          )}
          {rest.length > 0 && (
            <section aria-labelledby="org-rest-h">
              <h2 className="v2-h3" id="org-rest-h">
                In progress and done <span className="ui-muted ui-num">{rest.length}</span>
              </h2>
              <div className="v2-orglist-cards">
                {rest.map((o) => (
                  <ContinueCard key={o.id} o={o} />
                ))}
              </div>
            </section>
          )}
          <div className="v2-orglist-foot">
            <Button icon="folder" onClick={() => browse(cwd || roots[0]?.path || '/')}>
              Pick a folder to organize
            </Button>
            <Button variant="ghost" icon="history" onClick={() => setV2({ activityOpen: true, activityTab: 'history' })}>
              Finished earlier
            </Button>
          </div>
        </div>
      </div>
    </>
  );
}
