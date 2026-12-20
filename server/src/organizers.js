// The sidebar's Organizers list: the worker's runs and jobs, with each one's latest plan state from here, as one
// status: running (analysing, or its plan is being applied), needs_you (questions, suggestions or photos to
// sort, a paused job, an undone plan), done (its plan was applied, or nothing to do) or failed.
/** One organizer's status from the worker's row (o) and its latest plan here (state, created_at). */
export function organizerStatus(o, plan) {
  if (o.state === 'running') return { status: 'running', detail: o.detail };
  if (o.state === 'failed') return { status: 'failed', detail: o.detail };
  if (o.state === 'paused' || o.state === 'stopped') return { status: 'needs_you', detail: o.state === 'paused' ? 'Paused' : 'Stopped' };
  if (plan && plan.created_at >= (o.finished_at ?? 0) - 1000) {
    if (plan.state === 'proposed') return { status: 'needs_you', detail: 'Plan waiting for your approval' };
    if (plan.state === 'approved' || plan.state === 'applying') return { status: 'running', detail: 'Applying the plan' };
    if (plan.state === 'refused') return { status: 'failed', detail: 'The applier refused the plan' };
    if (plan.state === 'applied' || plan.state === 'partial') return { status: 'done', detail: o.kind === 'photos' ? 'Sorted' : 'Tidied' };
    if (plan.state === 'undone') return { status: 'needs_you', detail: 'Plan undone' };
  }
  if (o.questions > 0) return { status: 'needs_you', detail: `${o.questions} question${o.questions === 1 ? '' : 's'}` };
  if (o.pending > 0) return { status: 'needs_you', detail: o.kind === 'photos' ? `${o.detail} to sort` : o.detail };
  return { status: 'done', detail: o.detail };
}
