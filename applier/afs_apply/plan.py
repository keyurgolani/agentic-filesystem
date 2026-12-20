"""Plans: ids, versions and the canonical bytes their approval is bound to (stdlib only).

Version 3 (written by the server since phase 3):
  {version: 3, id, organizer, created_by: {kind, id}, title, folder, stamp, ops, invariants, units,
   counts, summary, text}
  op: {op: mkdir|move|rename|recycle, src?, dst?, path?, bundle?, unit?, card?, group?, reason?,
       pre?: {size, mtime_ms, sha1?}}
  invariants: [{type: "keeper", group, members: [path]}]   (one member must stay outside the bins)
  units: [{root, type, policy}]                              (nothing moves inside a unit)
Version 2 (phase 1 and 2) is read too: its keep_groups become keeper invariants and its roots are
ignored, because the policy comes from the applier's settings.
"""
import hashlib
import json
import os
import re

ID_RE = re.compile(r'^p[0-9a-f]{6}(?:[0-9a-f]{6})?$')
ORGANIZERS = ('photos', 'files', 'claude', 'action')
OPS = ('mkdir', 'move', 'rename', 'recycle')
MOVES = ('move', 'rename', 'recycle')


class Refused(Exception):
    """The whole plan is refused before anything changes (exit 1)."""

    def __init__(self, message, code='refused', op=None):
        super().__init__(message)
        self.code = code
        self.op = op


def valid_id(plan_id):
    return isinstance(plan_id, str) and bool(ID_RE.match(plan_id))


def canonical(plan):
    """Canonical JSON bytes (sorted keys, no spaces, UTF-8)."""
    return json.dumps(plan, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode('utf-8')


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def parse(data, plan_id=None):
    """A plan from its bytes (as approved). Raises Refused."""
    try:
        plan = json.loads(data.decode('utf-8') if isinstance(data, bytes) else data)
    except ValueError:
        raise Refused('the plan is not valid JSON', 'bad_plan')
    return normalise(plan, plan_id)


def normalise(plan, plan_id=None):
    if not isinstance(plan, dict):
        raise Refused('the plan is not an object', 'bad_plan')
    if plan.get('version') not in (2, 3):
        raise Refused('not a version 2 or 3 plan', 'bad_plan')
    if not valid_id(plan.get('id')) or (plan_id and plan.get('id') != plan_id):
        raise Refused('the plan id is missing or does not match', 'bad_plan')
    if not isinstance(plan.get('ops'), list):
        raise Refused('the plan has no ops list', 'bad_plan')
    if plan.get('organizer') not in ORGANIZERS:
        raise Refused('unknown organizer', 'bad_plan')
    if not isinstance(plan.get('stamp'), str) or not re.match(r'^\d{4}-\d{2}-\d{2}$', plan.get('stamp') or ''):
        raise Refused('the plan has no stamp (YYYY-MM-DD)', 'bad_plan')
    return derive(plan)


def derive(plan):
    """The fields the validator and the engine read: keeper invariants (v2 keep_groups too) and units."""
    inv = [dict(i) for i in plan.get('invariants') or [] if isinstance(i, dict)]
    if plan.get('version') == 2:
        for g in plan.get('keep_groups') or []:
            if isinstance(g, dict):
                inv.append({'type': 'keeper', 'group': g.get('group'), 'members': list(g.get('members') or [])})
    plan['_invariants'] = inv
    plan['_units'] = [u for u in plan.get('units') or [] if isinstance(u, dict) and isinstance(u.get('root'), str)]
    return plan


def find_file(plan_id, dirs):
    if not valid_id(plan_id):
        raise Refused('a plan id looks like p1a2b3c or p0123456789ab', 'bad_id')
    for d in dirs:
        fp = os.path.join(d, plan_id + '.json')
        if os.path.exists(fp):
            return fp
    raise Refused(f'plan {plan_id} not found in {", ".join(dirs)}', 'not_found')


def load_file(plan_id, dirs):
    fp = find_file(plan_id, dirs)
    try:
        with open(fp, 'rb') as f:
            data = f.read()
    except OSError as e:
        raise Refused(f'cannot read {fp}: {e.strerror}', 'not_found')
    plan = parse(data, plan_id)
    plan['_sha256'] = sha256(data)
    plan['_source'] = fp
    return plan
